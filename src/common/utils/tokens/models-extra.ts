/**
 * Extra models not yet in LiteLLM's official models.json
 * This file is consulted as a fallback when a model is not found in the main file.
 * Models should be removed from here once they appear in the upstream LiteLLM repository.
 * Retired entries stay: they price usage recorded before the model was retired.
 */

import type { LongContextRateClass } from "./modelStats";

// Long-context rates use LiteLLM's names, which carry the provider's published threshold
// in thousands of prompt tokens: `input_cost_per_token_above_272k_tokens`.
type LongContextRates = Partial<Record<`${LongContextRateClass}_above_${number}k_tokens`, number>>;

interface ModelData extends LongContextRates {
  max_input_tokens: number;
  max_output_tokens?: number;
  input_cost_per_token: number;
  output_cost_per_token: number;
  input_cost_per_image_token?: number;
  output_cost_per_image_token?: number;
  cache_read_input_image_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_read_input_token_cost?: number;
  litellm_provider?: string;
  mode?: string;
  supports_function_calling?: boolean;
  supports_vision?: boolean;
  supports_pdf_input?: boolean;
  supports_audio_input?: boolean;
  supports_video_input?: boolean;
  max_pdf_size_mb?: number;
  supports_reasoning?: boolean;
  supports_response_schema?: boolean;
  knowledge_cutoff?: string;
  supported_endpoints?: string[];
  // No longer offered: not in KNOWN_MODELS and hidden from the model catalog, but still
  // priced, so recorded usage keeps its cost. Retire a model with this flag; deleting its
  // entry would reprice its history at $0.
  retired?: true;
}

export const modelsExtra: Record<string, ModelData> = {
  // Muse Wonder preview: https://dev.meta.ai/docs/models and
  // https://dev.meta.ai/docs/pricing-rate-limits.md (no long-context premium).
  // models.dev supplies the practical output cap; reasoning stays private.
  // Wonder Full is Muse Code-only and must not be advertised as an API model.
  "meta/muse-wonder-1.0": {
    max_input_tokens: 1048576,
    max_output_tokens: 131072,
    input_cost_per_token: 0.000004,
    cache_read_input_token_cost: 0.0000002,
    output_cost_per_token: 0.00002,
    litellm_provider: "meta",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
    supported_endpoints: ["/v1/responses", "/v1/chat/completions", "/v1/messages"],
  },

  // Grok 4.7 - Released September 21, 2026. xAI's frontier coding and knowledge-work
  // model. Identical rates and limits to Grok 4.6: $2/M input, $0.50/M cached input,
  // $6/M output, all doubled once a prompt reaches the 200K long-context threshold
  // (xAI bills the long tier at >=200K; Xum's estimator switches above the threshold
  // and direct-xAI usage is reconciled to the exact billed cost). Priority Processing is a
  // separate request-time 2× multiplier and the Grok 4.7 Fast variant is Cursor/Grok
  // Build-only (not on the public xAI API), so neither is baked into these rates.
  "xai/grok-4.7": {
    max_input_tokens: 500000,
    // Leave max_output_tokens unset: StreamManager forwards it as the request
    // maxOutputTokens default, and xAI publishes no output limit for grok-4.7.
    input_cost_per_token: 0.000002, // $2 per million input tokens
    input_cost_per_token_above_200k_tokens: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.000006, // $6 per million output tokens
    output_cost_per_token_above_200k_tokens: 0.000012, // $12 per million output tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million cached input tokens
    cache_read_input_token_cost_above_200k_tokens: 0.000001, // $1 per million cached input tokens
    litellm_provider: "xai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    // xAI publishes only month precision ("May 2026"); keep it rather than inventing a day.
    knowledge_cutoff: "2026-05",
    supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
  },

  // Grok 4.6 - Released August 12, 2026. Superseded by Grok 4.7 as the curated xAI
  // model; still servable as the custom model string `xai:grok-4.6`.
  // Same $2/$6 headline rates as Grok 4.5 but a higher cached-input rate ($0.50 vs
  // $0.30). Pricing doubles for prompts above 200K tokens; Priority Processing is a
  // separate request-time 2× multiplier and is therefore not baked into these rates.
  "xai/grok-4.6": {
    max_input_tokens: 500000,
    // Leave max_output_tokens unset: StreamManager forwards it as the request
    // maxOutputTokens default, and xAI publishes no output limit for grok-4.6.
    input_cost_per_token: 0.000002, // $2 per million input tokens
    input_cost_per_token_above_200k_tokens: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.000006, // $6 per million output tokens
    output_cost_per_token_above_200k_tokens: 0.000012, // $12 per million output tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million cached input tokens
    cache_read_input_token_cost_above_200k_tokens: 0.000001, // $1 per million cached input tokens
    litellm_provider: "xai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-02-01",
    supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
  },

  // Grok 4.5 - Released July 2026. Superseded by Grok 4.6 as the curated xAI model;
  // still servable as the custom model string `xai:grok-4.5`.
  // Pricing doubles for prompts above 200K tokens; Priority Processing applies a
  // separate 2× multiplier at request time and is therefore not baked into these rates.
  "xai/grok-4.5": {
    max_input_tokens: 500000,
    // Leave max_output_tokens unset: StreamManager forwards it as the request
    // maxOutputTokens default. The published 500K figure is the context window,
    // not a verified generation cap, so inventing one can reject nonempty prompts.
    input_cost_per_token: 0.000002, // $2 per million input tokens
    input_cost_per_token_above_200k_tokens: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.000006, // $6 per million output tokens
    output_cost_per_token_above_200k_tokens: 0.000012, // $12 per million output tokens
    cache_read_input_token_cost: 0.0000003, // $0.30 per million cached input tokens
    cache_read_input_token_cost_above_200k_tokens: 0.0000006, // $0.60 per million cached input tokens
    litellm_provider: "xai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    supported_endpoints: ["/v1/chat/completions", "/v1/responses"],
  },

  // GPT Image 2 - image-generation model not yet in LiteLLM's bundled models.json.
  // OpenAI prices text input at $5/M tokens, image input at $8/M, cached text input at
  // $1.25/M, cached image input at $2/M, and generated image output at $30/M.
  "gpt-image-2": {
    max_input_tokens: 32000,
    input_cost_per_token: 0.000005, // $5 per million text input tokens
    cache_read_input_token_cost: 0.00000125, // $1.25 per million cached text input tokens
    input_cost_per_image_token: 0.000008, // $8 per million image input tokens
    cache_read_input_image_token_cost: 0.000002, // $2 per million cached image input tokens
    output_cost_per_image_token: 0.00003, // $30 per million generated image output tokens
    output_cost_per_token: 0.00003, // Xum maps image output tokens through outputTokens.
    litellm_provider: "openai",
    mode: "image_generation",
    supported_endpoints: ["/v1/images/generations"],
    supports_vision: true,
    supports_pdf_input: true,
  },

  // Claude Fable 5.2 - Released November 9, 2026, successor to Fable 5.1 in the
  // Mythos-class tier. Official pricing: $8/M input, $40/M output (20% below Fable 5.1),
  // 5-minute cache write $10/M (1.25x input), cache read $0.20/M (0.025x input, the same
  // multiplier as Fable 5.1). The 1-hour cache write tier ($16/M, 2x input) has no field
  // (displayUsage derives it from input), and fast mode ($16/$80) is a serviceTierPricing
  // factor. Native 1M context, 128K max output, effort ladder low..max with native xhigh;
  // adaptive thinking is always on (default effort high).
  // https://platform.claude.com/docs/en/models/fable-5-2/overview
  "claude-fable-5-2": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000008, // $8 per million input tokens
    output_cost_per_token: 0.00004, // $40 per million output tokens
    cache_creation_input_token_cost: 0.00001, // $10 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000002, // $0.20 per million tokens (0.025× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Mythos 5.2 - Released November 9, 2026 alongside Fable 5.2: the same model
  // with some safeguards lifted, for organizations verified through Anthropic's
  // verification programs. Identical specs and pricing to Fable 5.2 (see above).
  // https://platform.claude.com/docs/en/models/mythos-5-2/overview
  "claude-mythos-5-2": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000008, // $8 per million input tokens
    output_cost_per_token: 0.00004, // $40 per million output tokens
    cache_creation_input_token_cost: 0.00001, // $10 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000002, // $0.20 per million tokens (0.025× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Fable 5.1 - successor to Fable 5 in the Mythos-class tier at the same
  // input/output pricing: $10/M input, $50/M output, cache write 1.25x input. Cache
  // reads are cheaper than Fable 5 at $0.25/M (0.025x input, a quarter of the old
  // 0.1x ratio). Native 1M context, 128K max output, native xhigh effort level.
  "claude-fable-5-1": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.00001, // $10 per million input tokens
    output_cost_per_token: 0.00005, // $50 per million output tokens
    cache_creation_input_token_cost: 0.0000125, // $12.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.00000025, // $0.25 per million tokens (0.025× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Fable 5 / Mythos 5 - Released June 9, 2026
  // Mythos-class model (a tier above Opus). Fable 5 (`claude-fable-5`) is the
  // generally-available variant with safeguards; Mythos 5 (`claude-mythos-5`) is the same
  // underlying model with some safeguards lifted, restricted to trusted-access partners.
  // Both are priced identically: $10/M input, $50/M output. Cache pricing is inferred from
  // Anthropic's standard ratios (cache write 1.25× input, cache read 0.1× input), matching
  // the Opus 4.x shape. Native 1M context, 128K max output, native xhigh effort level.
  "claude-fable-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.00001, // $10 per million input tokens
    output_cost_per_token: 0.00005, // $50 per million output tokens
    cache_creation_input_token_cost: 0.0000125, // $12.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.000001, // $1.00 per million tokens (0.1× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Mythos 5.1 - successor to Mythos 5, the restricted-access (Project
  // Glasswing) twin of Fable 5.1 with identical announced specs and pricing:
  // $10/M input, $50/M output, cache write 1.25x input, cache read 0.025x input
  // ($0.25/M, down from Mythos 5's 0.1x), native 1M context, 128K max output,
  // native xhigh effort level.
  "claude-mythos-5-1": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.00001, // $10 per million input tokens
    output_cost_per_token: 0.00005, // $50 per million output tokens
    cache_creation_input_token_cost: 0.0000125, // $12.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.00000025, // $0.25 per million tokens (0.025× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Same underlying model as Fable 5 (identical pricing/shape); restricted access.
  "claude-mythos-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.00001, // $10 per million input tokens
    output_cost_per_token: 0.00005, // $50 per million output tokens
    cache_creation_input_token_cost: 0.0000125, // $12.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.000001, // $1.00 per million tokens (0.1× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // https://platform.claude.com/docs/en/models/opus-5-6/overview
  "claude-opus-5-6": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.00002, // $20 per million output tokens
    cache_creation_input_token_cost: 0.000005, // $5 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000002, // $0.20 per million tokens (0.05× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 5.5 - Released September 22, 2026
  // Official pricing: $4/M input, $20/M output (20% below Opus 5), 5-minute cache
  // write $5/M (1.25x input), cache read $0.20/M (0.05x input). The 1-hour cache
  // write tier ($8/M, 2x input) has no field (displayUsage derives it from input) and
  // fast mode ($8/$40) has no entry, matching the Opus 5 treatment. Native 1M context,
  // 128K max output, effort ladder low..max with native xhigh; thinking cannot be
  // disabled (default effort medium). https://platform.claude.com/docs/en/models/opus-5-5/overview
  "claude-opus-5-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.00002, // $20 per million output tokens
    cache_creation_input_token_cost: 0.000005, // $5 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000002, // $0.20 per million tokens (0.05× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 5 - Released July 24, 2026
  // Same pricing/shape as Opus 4.8: $5/M input, $25/M output, native 1M context
  // (both default and maximum), 128K max output, full effort ladder with native
  // xhigh and max. Thinking is on by default. Fast mode (research preview, Claude
  // API only) is billed at 2x standard rates ($10/$50) and is not exposed as its
  // own first-class entry.
  "claude-opus-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000005, // $5 per million input tokens
    output_cost_per_token: 0.000025, // $25 per million output tokens
    cache_creation_input_token_cost: 0.00000625, // $6.25 per million tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 4.8 - Released May 28, 2026
  // Same pricing/shape as Opus 4.7: $5/M input, $25/M output, native 1M context,
  // 128K max output, native xhigh effort level. Defaults to high effort on all
  // surfaces; "fast mode" (separate provider tier) is billed at 2× standard rates
  // ($10/$50) and is not exposed as its own first-class entry yet.
  "claude-opus-4-8": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000005, // $5 per million input tokens
    output_cost_per_token: 0.000025, // $25 per million output tokens
    cache_creation_input_token_cost: 0.00000625, // $6.25 per million tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 4.7 - Released April 2026
  // Native 1M context at standard pricing: $5/M input, $25/M output.
  // 128K max output tokens. Supports native xhigh effort level.
  "claude-opus-4-7": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000005, // $5 per million input tokens
    output_cost_per_token: 0.000025, // $25 per million output tokens
    cache_creation_input_token_cost: 0.00000625, // $6.25 per million tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 4.6 - Released February 2026
  // Native 1M context at standard pricing: $5/M input, $25/M output.
  // 128K max output tokens.
  "claude-opus-4-6": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000005, // $5 per million input tokens
    output_cost_per_token: 0.000025, // $25 per million output tokens
    cache_creation_input_token_cost: 0.00000625, // $6.25 per million tokens
    cache_read_input_token_cost: 0.0000005, // $0.50 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    // User-reported issue: Opus 4.6 should accept PDF attachments like other Claude 4.x models.
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // https://platform.claude.com/docs/en/models/sonnet-5-6/overview
  "claude-sonnet-5-6": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002, // $2 per million input tokens
    output_cost_per_token: 0.00001, // $10 per million output tokens
    cache_creation_input_token_cost: 0.0000025, // $2.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million tokens (0.05× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Sonnet 5.5 - Released September 28, 2026
  // Official pricing: $2/M input, $10/M output, 5-minute cache write $2.50/M (1.25x input),
  // cache read $0.10/M (0.05x input, half of Sonnet 5's 0.1x per the prompt-caching pricing
  // table). The 1-hour cache-write tier ($4/M, 2x input) has no field: displayUsage derives
  // it from the input rate.
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing Native 1M context,
  // 128K max output, effort low..max with native xhigh; thinking cannot be disabled.
  // https://platform.claude.com/docs/en/models/sonnet-5-5/overview
  "claude-sonnet-5-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002, // $2 per million input tokens
    output_cost_per_token: 0.00001, // $10 per million output tokens
    cache_creation_input_token_cost: 0.0000025, // $2.50 per million tokens (1.25× input)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million tokens (0.05× input)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Sonnet 5 - Released June 30, 2026
  // Native 1M context. Official pricing $2/M input, $10/M output, 5-minute cache write
  // $2.50/M, cache read $0.20/M. The launch-era "$3/$15 after an Aug 31 intro period" note
  // was stale: Anthropic's model page and the Sonnet 5.5 launch ("priced the same as
  // Sonnet 5 at $2 ... $10") both list $2/$10.
  // https://platform.claude.com/docs/en/models/sonnet-5/overview
  // 128K max output (up from Sonnet 4.6's 64K); supports adaptive thinking + effort (incl. xhigh).
  "claude-sonnet-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002, // $2 per million input tokens
    output_cost_per_token: 0.00001, // $10 per million output tokens
    cache_creation_input_token_cost: 0.0000025, // $2.50 per million tokens
    cache_read_input_token_cost: 0.0000002, // $0.20 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Sonnet 4.6 - Released February 2026
  // Native 1M context at standard pricing: $3/M input, $15/M output.
  // 64K max output tokens, supports adaptive thinking + effort parameter.
  "claude-sonnet-4-6": {
    max_input_tokens: 1000000,
    max_output_tokens: 64000,
    input_cost_per_token: 0.000003, // $3 per million input tokens
    output_cost_per_token: 0.000015, // $15 per million output tokens
    cache_creation_input_token_cost: 0.00000375, // $3.75 per million tokens
    cache_read_input_token_cost: 0.0000003, // $0.30 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Opus 4.5 - Released November 24, 2025
  // $5/M input, $25/M output (price drop from Opus 4.1's $15/$75)
  // 64K max output tokens (matches Sonnet 4.5)
  "claude-opus-4-5": {
    max_input_tokens: 200000,
    max_output_tokens: 64000,
    input_cost_per_token: 0.000005, // $5 per million input tokens
    output_cost_per_token: 0.000025, // $25 per million output tokens
    cache_creation_input_token_cost: 0.00000625, // $6.25 per million tokens (estimated)
    cache_read_input_token_cost: 0.0000005, // $0.50 per million tokens (estimated)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // GPT-6 tiers: the 1.05M total window accepts at most 922K input tokens. Above
  // 272K input, the full request costs 2x input/cache and 1.5x output.
  // GPT-6.2 Sol and Astra - Released November 17, 2026. Cache writes are the
  // 30-minute rate (1.25x input); Xum does not request 12-hour retention. Like
  // GPT-6.1 Sol, reasoning cannot be disabled and Chat Completions has no tool
  // calling, so supports_function_calling holds for the default Responses wire
  // format only.
  // Ref: https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // Ref: https://developers.openai.com/api/docs/models/gpt-6.2-astra
  "gpt-6.2-sol": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002, // $2 per million input tokens (<272K prompt tokens)
    input_cost_per_token_above_272k_tokens: 0.000004, // $4 per million input tokens (>272K)
    output_cost_per_token: 0.00001, // $10 per million output tokens (<272K prompt tokens)
    output_cost_per_token_above_272k_tokens: 0.000015, // $15 per million output tokens (>272K)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million cached input tokens (<272K)
    cache_read_input_token_cost_above_272k_tokens: 0.0000002, // $0.20 per million cached input tokens (>272K)
    cache_creation_input_token_cost: 0.0000025, // $2.50 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_272k_tokens: 0.000005, // $5 per million tokens (1.25x long-context input)
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-06-01",
  },
  "gpt-6.2-astra": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000008, // $8 per million input tokens (<272K prompt tokens)
    input_cost_per_token_above_272k_tokens: 0.000016, // $16 per million input tokens (>272K)
    output_cost_per_token: 0.00004, // $40 per million output tokens (<272K prompt tokens)
    output_cost_per_token_above_272k_tokens: 0.00006, // $60 per million output tokens (>272K)
    cache_read_input_token_cost: 0.0000004, // $0.40 per million cached input tokens (<272K)
    cache_read_input_token_cost_above_272k_tokens: 0.0000008, // $0.80 per million cached input tokens (>272K)
    cache_creation_input_token_cost: 0.00001, // $10 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_272k_tokens: 0.00002, // $20 per million tokens (1.25x long-context input)
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-05-18",
  },

  // GPT-6.3 Astra - Released December 11, 2026, at GPT-6.2 Astra's rates and limits.
  // Its page lists audio input, but supports_audio_input stays unset: no Xum code
  // reads it, and the AI SDK's Responses converter rejects audio file parts.
  // Ref: https://developers.openai.com/api/docs/models/gpt-6.3-astra
  "gpt-6.3-astra": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000008, // $8 per million input tokens (<272K prompt tokens)
    input_cost_per_token_above_272k_tokens: 0.000016, // $16 per million input tokens (>272K)
    output_cost_per_token: 0.00004, // $40 per million output tokens (<272K prompt tokens)
    output_cost_per_token_above_272k_tokens: 0.00006, // $60 per million output tokens (>272K)
    cache_read_input_token_cost: 0.0000004, // $0.40 per million cached input tokens (<272K)
    cache_read_input_token_cost_above_272k_tokens: 0.0000008, // $0.80 per million cached input tokens (>272K)
    cache_creation_input_token_cost: 0.00001, // $10 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_272k_tokens: 0.00002, // $20 per million tokens (1.25x long-context input)
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-05-18",
  },

  // GPT-6.1 Sol - Released September 29, 2026: $2/M input, $10/M output, cached
  // input 5% of input ($0.10/M). Like Astra, reasoning cannot be disabled and Chat
  // Completions has no tool calling, so supports_function_calling holds for the
  // default Responses wire format only.
  // Ref: https://developers.openai.com/api/docs/models/gpt-6.1-sol
  "gpt-6.1-sol": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002, // $2 per million input tokens (<272K prompt tokens)
    input_cost_per_token_above_272k_tokens: 0.000004, // $4 per million input tokens (>272K)
    output_cost_per_token: 0.00001, // $10 per million output tokens (<272K prompt tokens)
    output_cost_per_token_above_272k_tokens: 0.000015, // $15 per million output tokens (>272K)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million cached input tokens (<272K)
    cache_read_input_token_cost_above_272k_tokens: 0.0000002, // $0.20 per million cached input tokens (>272K)
    cache_creation_input_token_cost: 0.0000025, // $2.50 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_272k_tokens: 0.000005, // $5 per million tokens (1.25x long-context input)
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-04-30",
  },

  // GPT-6 Luna - Released September 22, 2026. Function calling with reasoning
  // requires Responses (our default).
  // Ref: https://developers.openai.com/api/docs/models/gpt-6-luna
  "gpt-6-luna": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.0000001,
    input_cost_per_token_above_272k_tokens: 0.0000002,
    output_cost_per_token: 0.0000005,
    output_cost_per_token_above_272k_tokens: 0.00000075,
    cache_read_input_token_cost: 0.00000001,
    cache_read_input_token_cost_above_272k_tokens: 0.00000002,
    cache_creation_input_token_cost: 0.000000125,
    cache_creation_input_token_cost_above_272k_tokens: 0.00000025,
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-05-18",
  },

  // GPT-6 Astra - Released September 3, 2026 (OpenAI's frontier tier).
  // Model page: 1.05M context window, 128K max output, Apr 30
  // 2026 cutoff. Base pricing: $10/M input, $50/M output, $1/M cached input;
  // cache writes billed at 1.25x the active input rate ($12.50/M base). Prompts
  // above 272K input tokens bill the full request at 2x input / 1.5x output:
  // $20/M input, $75/M output, $2/M cached input, $25/M cache writes.
  // supports_function_calling holds for the default Responses wire format only:
  // Astra is served on Chat Completions too, but OpenAI's reasoning guide states
  // tool calling requires the Responses API there, so the `chatCompletions`
  // wireFormat opt-in loses tools for this model.
  // Ref: https://developers.openai.com/api/docs/models/gpt-6-astra
  // Ref: https://developers.openai.com/api/docs/pricing
  // Ref: https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort
  "gpt-6-astra": {
    max_input_tokens: 1050000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.00001, // $10 per million input tokens (<272K prompt tokens)
    input_cost_per_token_above_272k_tokens: 0.00002, // $20 per million input tokens (>272K)
    output_cost_per_token: 0.00005, // $50 per million output tokens (<272K prompt tokens)
    output_cost_per_token_above_272k_tokens: 0.000075, // $75 per million output tokens (>272K)
    cache_read_input_token_cost: 0.000001, // $1 per million cached input tokens (<272K)
    cache_read_input_token_cost_above_272k_tokens: 0.000002, // $2 per million cached input tokens (>272K)
    cache_creation_input_token_cost: 0.0000125, // $12.50 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_272k_tokens: 0.000025, // $25 per million tokens (1.25x long-context input)
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-04-30",
  },

  // GPT-6 Sol - Released September 22, 2026; retired by GPT-6.1 Sol (#5258). Above 272K
  // input, the full request costs 2x input/cache and 1.5x output.
  // Ref: https://developers.openai.com/api/docs/models/gpt-6-sol
  "gpt-6-sol": {
    max_input_tokens: 922000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.000002,
    input_cost_per_token_above_272k_tokens: 0.000004,
    output_cost_per_token: 0.00001,
    output_cost_per_token_above_272k_tokens: 0.000015,
    cache_read_input_token_cost: 0.0000002,
    cache_read_input_token_cost_above_272k_tokens: 0.0000004,
    cache_creation_input_token_cost: 0.0000025,
    cache_creation_input_token_cost_above_272k_tokens: 0.000005,
    litellm_provider: "openai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2026-04-20",
    retired: true,
  },

  // Gemini 3.5 Flash - GA on May 19, 2026. Google AI docs list a stable
  // `gemini-3.5-flash` model ID with 1M context, 65K max output, standard
  // pricing of $1.50/M input, $9/M output, and $0.15/M cached input.
  // Source: Google DeepMind Gemini 3.5 Flash model info and Gemini API pricing docs as of 2026-05-20.
  "gemini-3.5-flash": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.0000015, // $1.50 per million input tokens
    output_cost_per_token: 0.000009, // $9 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.00000015, // $0.15 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2025-01",
  },

  // Gemini 3.6 Flash - GA on July 21, 2026. Stable `gemini-3.6-flash` model ID with
  // 1M context, 65K max output, $1.50/M input, $7.50/M output. Source: Google AI
  // Gemini API model and latest-model docs as of 2026-07-21. The $0.15/M cached
  // input rate carries over from 3.5 Flash, cross-checked against Artificial
  // Analysis' blended rate for 3.6 Flash.
  "gemini-3.6-flash": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.0000015, // $1.50 per million input tokens
    output_cost_per_token: 0.0000075, // $7.50 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.00000015, // $0.15 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 3.7 Flash - GA on August 13, 2026. Stable `gemini-3.7-flash` model ID with
  // 1M context, 65K max output. We encode the introductory rates Google actually
  // bills through December 31, 2026 ($0.75/M input, $3.75/M output, $0.075/M cached
  // input) so displayed costs and goal budgets match real charges. TODO(2027-01-01):
  // raise to the standard list rates ($1.50/$7.50/$0.15) when the intro pricing
  // expires. Source: Gemini API pricing docs as of 2026-08-13.
  "gemini-3.7-flash": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.00000075, // $0.75 per million input tokens (intro rate)
    output_cost_per_token: 0.00000375, // $3.75 per million output tokens, including thinking tokens (intro rate)
    cache_read_input_token_cost: 0.000000075, // $0.075 per million cached input tokens (intro rate)
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Argon - GA on the Gemini API on October 13, 2026. Stable `gemini-4-argon`
  // model ID; input, thinking, and output share one 1,048,576-token window. A synchronous
  // request caps output at 65,536 tokens: a larger max_output_tokens opts into long decode
  // (CONTINUATION hops), which Xum does not drive, and streamManager sends this value as
  // maxOutputTokens. We encode the introductory rates Google bills through November 30,
  // 2026 ($2/M input, $10/M output, $0.10/M implicitly cached input) so displayed costs
  // and goal budgets match real charges. TODO(2026-12-01): raise to the standard rates
  // ($4/$20/$0.20). No >200K tier. Source: Gemini API model and pricing docs, 2026-10-14.
  "gemini-4-argon": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.000002, // $2 per million input tokens (intro rate)
    output_cost_per_token: 0.00001, // $10 per million output tokens, including thinking tokens (intro rate)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million cached input tokens (intro rate)
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Argon Cyber Permissive - Vertex AI only (`google-vertex:`), for projects on
  // its own allowlist (Fairwind program), in the `global` and `us` locations. Limits as
  // Gemini 4 Argon above, including the 65,536-token synchronous output cap. Argon's
  // introductory rates do not apply: $4/M input, $20/M output, $0.20/M cached input at
  // `global` (`us` bills 10% more). Source: Vertex AI model and pricing docs, 2026-10-23.
  "gemini-4-argon-cyber-permissive": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.00002, // $20 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.0000002, // $0.20 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Carbon - GA on the Gemini API and Vertex AI on November 10, 2026. Stable
  // `gemini-4-carbon` model ID; input, thinking, and output share one 1,048,576-token
  // window. Like Argon, a synchronous request caps output at 65,536 tokens (a larger
  // max_output_tokens opts into long decode, which Xum does not drive). We encode the
  // introductory rates Google bills through November 30, 2026 ($2/M input, $10/M output,
  // $0.10/M implicitly cached input). TODO(2026-12-01): raise to the standard rates
  // ($4/$20/$0.20). No >200K tier. Source: Gemini API model and pricing docs, 2026-11-10.
  "gemini-4-carbon": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.000002, // $2 per million input tokens (intro rate)
    output_cost_per_token: 0.00001, // $10 per million output tokens, including thinking tokens (intro rate)
    cache_read_input_token_cost: 0.0000001, // $0.10 per million cached input tokens (intro rate)
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Neon - GA on the paid Gemini API on November 18, 2026. Stable
  // `gemini-4-neon` model ID; limits as Carbon (one shared 1,048,576-token window, 65,536
  // tokens per synchronous request). No introductory rate: $3/M input, $15/M output,
  // $0.15/M implicitly cached input (explicit caching is not supported). No >200K tier.
  // Source: Gemini API model and pricing docs, 2026-11-20.
  "gemini-4-neon": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.000003, // $3 per million input tokens
    output_cost_per_token: 0.000015, // $15 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.00000015, // $0.15 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Carbon Cyber Permissive - Vertex AI only (`google-vertex:`), for projects on
  // its own allowlist (Fairwind program), in the `global` and `us` locations. Limits as
  // Gemini 4 Carbon above, including the 65,536-token synchronous output cap. Carbon's
  // introductory rates do not apply: $4/M input, $20/M output, $0.20/M cached input at
  // `global` (`us` bills 10% more). Source: Vertex AI model and pricing docs, 2026-11-10.
  "gemini-4-carbon-cyber-permissive": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.000004, // $4 per million input tokens
    output_cost_per_token: 0.00002, // $20 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.0000002, // $0.20 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 4 Hydrogen - GA on the free and paid Gemini API tiers (November 2026).
  // Stable `gemini-4-hydrogen` model ID; input, thinking, and output share one
  // 1,048,576-token window. Like Argon and Carbon, a synchronous request caps output
  // at 65,536 tokens (a larger max_output_tokens opts into long decode, which Xum
  // does not drive). Paid pricing is flat (no expiry dates, unlike Carbon's intro
  // rates): $1.50/M input, $7.50/M output including thinking tokens, $0.075/M
  // implicitly cached input. No >200K tier. Hydrogen's migration guide drops
  // temperature/top_p/top_k, and the server ignores custom values rather than
  // rejecting them (no 400, unlike Carbon), so forwarding overrides would still
  // silently do nothing. Source: Gemini API model, pricing, and migration docs,
  // 2026-11-13.
  "gemini-4-hydrogen": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.0000015, // $1.50 per million input tokens
    output_cost_per_token: 0.0000075, // $7.50 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.000000075, // $0.075 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 3.8 Flash - GA on September 2, 2026. Stable `gemini-3.8-flash` model ID with
  // 1M context, 64K max output (DeepMind model card). Like 3.7 Flash, we encode the
  // introductory rates Google actually bills through December 31, 2026 ($0.75/M input,
  // $3.75/M output, $0.075/M cached input) so displayed costs and goal budgets match
  // real charges. TODO(2027-01-01): raise to the standard list rates ($1.50/$7.50/$0.15)
  // when the intro pricing expires. Source: Gemini API pricing docs as of 2026-09-02.
  // Note: 3.8 Flash rejects thinkingLevel "minimal" (see isGeminiFlashMinimalRejectingModelName).
  "gemini-3.8-flash": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.00000075, // $0.75 per million input tokens (intro rate)
    output_cost_per_token: 0.00000375, // $3.75 per million output tokens, including thinking tokens (intro rate)
    cache_read_input_token_cost: 0.000000075, // $0.075 per million cached input tokens (intro rate)
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 3.8 Flash Cyber - GA on September 16, 2026, on Vertex AI only (`google-vertex:`;
  // the Gemini API returns not found), for allowlisted projects (Fairwind program), in the
  // `global` and `us` locations. Limits as 3.8 Flash, but 3.8 Flash's introductory rates do
  // not apply: $1.50/M input, $7.50/M output, $0.15/M cached input at `global` (`us` bills
  // 10% more). Google's model page lists function calling as unsupported, yet Vertex took
  // function declarations and returned a functionCall on 2026-10-23, so agent tools work.
  // Source: Vertex AI model and pricing docs, 2026-10-23.
  "gemini-3.8-flash-cyber": {
    max_input_tokens: 1048576,
    max_output_tokens: 65536,
    input_cost_per_token: 0.0000015, // $1.50 per million input tokens
    output_cost_per_token: 0.0000075, // $7.50 per million output tokens, including thinking tokens
    cache_read_input_token_cost: 0.00000015, // $0.15 per million cached input tokens
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_audio_input: true,
    supports_video_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Gemini 3.1 Pro Preview - Released February 19, 2026
  // Tiered pricing: ≤200K tokens $2/M input, $12/M output; >200K tokens $4/M input, $18/M output
  // 1M input context, ~64K max output tokens
  "gemini-3.1-pro-preview": {
    max_input_tokens: 1048576,
    max_output_tokens: 65535,
    input_cost_per_token: 0.000002, // $2 per million input tokens (≤200K)
    output_cost_per_token: 0.000012, // $12 per million output tokens (≤200K)
    input_cost_per_token_above_200k_tokens: 0.000004, // $4 per million input tokens (>200K)
    output_cost_per_token_above_200k_tokens: 0.000018, // $18 per million output tokens (>200K)
    cache_read_input_token_cost: 2e-7,
    litellm_provider: "vertex_ai-language-models",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
    knowledge_cutoff: "2025-01",
  },

  // Claude Haiku 5.5 - Released October 7, 2026
  // Official tiered pricing, split at 100K prompt tokens (5x above):
  //   <=100K: $0.10/M input, $0.50/M output, 5-minute cache write $0.125/M, cache read $0.01/M
  //   >100K:  $0.50/M input, $2.50/M output, 5-minute cache write $0.625/M, cache read $0.05/M
  // The 1-hour cache-write tier ($0.20/M, $1/M above 100K) has no field: displayUsage
  // derives it as 2x the tier's input rate. Native 1M context, 128K max output, adaptive
  // thinking only.
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  "claude-haiku-5-5": {
    max_input_tokens: 1000000,
    max_output_tokens: 128000,
    input_cost_per_token: 0.0000001, // $0.10 per million input tokens
    input_cost_per_token_above_100k_tokens: 0.0000005, // $0.50 per million input tokens (>100K)
    output_cost_per_token: 0.0000005, // $0.50 per million output tokens
    output_cost_per_token_above_100k_tokens: 0.0000025, // $2.50 per million output tokens (>100K)
    cache_creation_input_token_cost: 0.000000125, // $0.125 per million tokens (1.25x input)
    cache_creation_input_token_cost_above_100k_tokens: 0.000000625, // $0.625 per million (>100K)
    cache_read_input_token_cost: 0.00000001, // $0.01 per million tokens (0.1x input)
    cache_read_input_token_cost_above_100k_tokens: 0.00000005, // $0.05 per million (>100K)
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_pdf_input: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // Claude Haiku 4.5 - Released October 15, 2025
  // $1/M input, $5/M output
  "claude-haiku-4-5": {
    max_input_tokens: 200000,
    max_output_tokens: 8192,
    input_cost_per_token: 0.000001, // $1 per million input tokens
    output_cost_per_token: 0.000005, // $5 per million output tokens
    cache_creation_input_token_cost: 0.00000125, // $1.25 per million tokens
    cache_read_input_token_cost: 0.0000001, // $0.10 per million tokens
    litellm_provider: "anthropic",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_response_schema: true,
  },

  // Z.AI GLM 4.6 via OpenRouter
  // $0.40/M input, $1.75/M output (OpenRouter pricing)
  // 200K context window, supports tool use and reasoning
  "openrouter/z-ai/glm-4.6": {
    max_input_tokens: 202752,
    max_output_tokens: 202752,
    input_cost_per_token: 0.0000004, // $0.40 per million input tokens
    output_cost_per_token: 0.00000175, // $1.75 per million output tokens
    litellm_provider: "openrouter",
    mode: "chat",
    supports_function_calling: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // GLM 5.3 Flash list pricing and limits for the direct Z.ai provider.
  "zai/glm-5.3-flash": {
    max_input_tokens: 1048576,
    max_output_tokens: 131072,
    input_cost_per_token: 0.00000015, // $0.15 per million input tokens
    output_cost_per_token: 0.0000005, // $0.50 per million output tokens
    cache_read_input_token_cost: 0.00000003, // $0.03 per million cached input tokens
    litellm_provider: "zai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
  },

  // Kimi K3 - released July 16, 2026. 1M context, 128K max output, text+image input.
  // Keyed on the direct provider; OpenRouter-routed requests canonicalize to this id.
  "moonshotai/kimi-k3": {
    max_input_tokens: 1048576,
    max_output_tokens: 131072,
    input_cost_per_token: 0.000003, // $3 per million input tokens
    output_cost_per_token: 0.000015, // $15 per million output tokens
    cache_read_input_token_cost: 0.0000003, // $0.30 per million cached input tokens
    litellm_provider: "moonshotai",
    mode: "chat",
    supports_function_calling: true,
    supports_vision: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // DeepSeek V4 Pro - Released April 24, 2026 (Preview)
  // 1.6T total / 49B active MoE params; 1M context, 384K max output.
  // Standard pricing: $1.74/M input, $3.48/M output (full price; an introductory 75%
  // discount runs through 2026/05/05 but we record the post-discount baseline so
  // billing/forecasts don't silently regress when the promo ends).
  // Cache-hit input pricing is documented at 1/10 of input price.
  "deepseek-v4-pro": {
    max_input_tokens: 1000000,
    max_output_tokens: 384000,
    input_cost_per_token: 0.00000174, // $1.74 per million input tokens
    output_cost_per_token: 0.00000348, // $3.48 per million output tokens
    cache_read_input_token_cost: 0.000000174, // 1/10 of input price
    litellm_provider: "deepseek",
    mode: "chat",
    supports_function_calling: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },

  // DeepSeek V4 Flash - Released April 24, 2026 (Preview)
  // 284B total / 13B active MoE params; 1M context, 384K max output.
  // Pricing: $0.14/M input, $0.28/M output. Cache-hit input is 1/10 of input price.
  // Legacy `deepseek-chat` (non-thinking) and `deepseek-reasoner` (thinking) currently
  // route to V4-Flash compatibility modes and retire 2026-07-24.
  "deepseek-v4-flash": {
    max_input_tokens: 1000000,
    max_output_tokens: 384000,
    input_cost_per_token: 0.00000014, // $0.14 per million input tokens
    output_cost_per_token: 0.00000028, // $0.28 per million output tokens
    cache_read_input_token_cost: 0.000000014, // 1/10 of input price
    litellm_provider: "deepseek",
    mode: "chat",
    supports_function_calling: true,
    supports_reasoning: true,
    supports_response_schema: true,
  },
};
