/**
 * This oracle owns the promise that every request Xum sends carries only prompt-cache markers
 * its provider accepts, on the stable prefix and with the turn's TTL, and none where caching is
 * off. It owns the marking helpers of `cacheStrategy.ts` and the Anthropic wire wrapper's
 * marking (`providerModelFactory.ts#markAnthropicCacheBody`).
 *
 * ```ts
 * generateText({ model: anthropicOverTheWrapper, messages: assembled, tools: marked }) // each step's body:
 * // → at most 4 markers, none on thinking, empty text or a deferred tool, no top-level cache_control
 * // → keeps the previous body up to its last marker, and marks within 19 lookback positions
 * // → the stable system block and the last non-deferred tool marked, the volatile tail not
 * // → every marker with the turn's TTL: the agent's, else anthropic.cacheTtl, else the extra's, else 5m
 * // → every marker exactly { type: "ephemeral" } or { type: "ephemeral", ttl: "5m" | "1h" }
 * generateText({ model: bedrockGoogleOpenAIOrZdr, ... }) // → no marker on the wire; one OpenAI breakpoint at most
 * generateText({ model: officialGpt6WithApiKey, system: [stable, volatile] }) // → the breakpoint on the stable block
 * applyCacheControl(messages, "anthropic:claude-opus-5-5", "1h") // → only the last part's marker changes
 * ```
 *
 * Why does a supported `providers.jsonc` extra break every tool turn? (`modelParameters` passes
 * any unrecognized key through as a provider option, and `getAnthropicCacheTtl` reads this one's
 * TTL.) `modelParameters["*"].cacheControl` reaches the body as a top-level `cache_control`, and
 * Anthropic counts it: "the automatic cache breakpoint uses one of the 4 available breakpoint
 * slots". From the second step on, the body already carries four markers: the last tool, the
 * stable system block, the first user row, and the newest block. The fifth is a 400 ("A maximum
 * of 4 blocks with cache_control may be provided. Found 5.", the error #3112 fixed for
 * `anthropic.cacheTtl`).
 *
 * Three parts decide where markers land. The helpers mark the request before the SDK sees it:
 * the stable system row, the last non-deferred tool, and the last message. The wrapper works on
 * the final body of every step: it marks the newest block, puts one TTL on every marker, and
 * under `disableBetaFeatures` strips them all. The lookback window is Anthropic's: a marker
 * reads a cache entry at most 20 positions back, and a run of tool_use or tool_result blocks
 * counts as one position.
 *
 * Eight laws hold. Accepted markers: for every Anthropic body, at every step, at most 4 markers,
 * none on a block that cannot be cached, no 1h after a 5m, and never a top-level one (Xum strips
 * the extra's and keeps its TTL). A growing chat reads its cache: a request that adds fewer than
 * 20 positions keeps the previous request's prefix up to its last marker and marks within 19
 * positions of it; a prefix swap starts over. Stable placement: the stable block and the last
 * non-deferred tool carry the markers, the volatile tail does not. One TTL: every marker carries
 * the turn's TTL. No markers where caching is off: on Bedrock, Google, OpenAI-wire, custom or
 * Coder routes whose wire is not Anthropic's, and under `disableBetaFeatures`, no marker reaches
 * the wire, even one added upstream; OpenAI's explicit breakpoint appears at most once, only on
 * the direct official GPT-6 route with API-key auth, on the first input message. Marking keeps
 * everything else: the helpers and the wrapper change only the marked part's marker, are
 * idempotent and deterministic, never mutate or throw, and forward what they cannot mark as is.
 * The OpenAI breakpoint sits on the stable block: on the direct official GPT-6 route with API-key
 * auth, a non-empty stable block carries OpenAI's one explicit breakpoint, the volatile tail not.
 * Marker shape: every Anthropic marker on the wire is `{ type: "ephemeral" }` with an optional
 * ttl of 5m or 1h, and nothing else, whatever shape it had when it reached the wrapper.
 *
 * The chats run turn by turn through the real `@ai-sdk/anthropic` and the real wrapper, with
 * scripted replies and a fake fetch; each turn's history is the last one plus the SDK's response
 * messages and a new user row, built as `assemblePromptPayload` builds it. The model reads only
 * the plan: the lookback positions each request adds, the last non-deferred tool, and the TTL
 * sources in their documented order. The routes table holds each route's eligibility from its
 * case in `cacheStrategy.test.ts`; law 5 sends one request per route through that route's own
 * SDK, and so does the OpenAI breakpoint law on the routes that take one. The frame law predicts
 * each helper's output from its input.
 *
 * Limits: growth of 20 or more positions between two requests is outside law 2, and the real
 * history rebuild between turns belongs to the request-byte-parity oracle (decisions on
 * 2026-12-06). Only Messages API bodies reach the wrapper. What a marker on `web_search` caches,
 * and whether a marker on thinking or empty text is a 400 or ignored, are not judged.
 * OpenRouter's wire is another service's.
 */

import fc from "fast-check";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { anthropic, createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  generateText,
  jsonSchema,
  stepCountIs,
  tool,
  type LanguageModel,
  type ModelMessage,
  type SystemModelMessage,
  type Tool,
} from "ai";
import { oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import {
  applyCacheControl,
  applyCacheControlToTools,
  createCachedSystemMessage,
  createOpenAICachedSystemMessage,
  resolveTurnAnthropicCacheTtl,
  supportsAnthropicCache,
} from "@/common/utils/ai/cacheStrategy";
import {
  requestSystemPrefix,
  stripMessageCacheControl,
} from "@/node/services/continuousCompactionJournal";
import {
  wireAnthropicCacheTtl,
  wrapFetchWithAnthropicCacheControl,
} from "@/node/services/providerModelFactory";

// The SDK prints each warning (a marker it drops, say) unless this is off.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DELEGATED_DECISION =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
/** The provider docs each authority quotes, with the day it was read. */
const DOCS = {
  anthropicCaching: {
    url: "https://platform.claude.com/docs/en/build-with-claude/prompt-caching",
    read: "2026-12-06",
  },
  openaiCaching: {
    url: "https://platform.openai.com/docs/guides/prompt-caching",
    read: "2026-12-05",
  },
} as const;
const CACHING_DOC = `${DOCS.anthropicCaching.url} (read ${DOCS.anthropicCaching.read})`;
const OPENAI_CACHING_DOC = `${DOCS.openaiCaching.url} (read ${DOCS.openaiCaching.read})`;

type Ttl = "5m" | "1h";

// ---------------------------------------------------------------------------------------------
// The wire as Anthropic's cache reads it: one ordered list of blocks, tools first, then system,
// then messages ("Cache prefixes are created in the following order: tools, system, then
// messages"). A marker is a block's `cache_control`, or the body's top-level one (automatic
// caching), which "uses one of the 4 available breakpoint slots".
// ---------------------------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = Record<string, Json>;

const isJsonRecord = (value: Json | undefined): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordsOf = (value: Json | undefined): JsonRecord[] =>
  Array.isArray(value) ? value.filter(isJsonRecord) : [];

/** A marker's TTL: Anthropic's default is 5m ("The default TTL is 5 minutes"). */
function ttlOf(marker: Json | undefined): string {
  return isJsonRecord(marker) && typeof marker.ttl === "string" ? marker.ttl : "5m";
}

interface WireBlock {
  /** Where the block sits, for violation messages: `tool:<name>`, `system:<i>`, `msg:<i>:<j>`. */
  where: string;
  type: string;
  text: string | undefined;
  /** The block without its markers, for prefix comparisons. */
  key: string;
  /** The block's own marker, or the first marker nested in its content (a tool_result's). */
  marked: boolean;
}

interface WireMarker {
  where: string;
  blockType: string;
  ttl: string;
  emptyText: boolean;
  deferredTool: boolean;
}

function withoutMarkers(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutMarkers);
  if (!isJsonRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, inner]) => [key, withoutMarkers(inner)])
  );
}

/** Every value in `value` under a key of `keys`, at its path (`$.a[0].b`), outermost first. */
function keyValues(
  value: Json,
  keys: ReadonlySet<string>,
  at = "$"
): { where: string; value: Json }[] {
  if (Array.isArray(value))
    return value.flatMap((inner, i) => keyValues(inner, keys, `${at}[${i}]`));
  if (!isJsonRecord(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => [
    ...(keys.has(key) ? [{ where: `${at}.${key}`, value: inner }] : []),
    ...keyValues(inner, keys, `${at}.${key}`),
  ]);
}

/** The blocks of a Messages API body in cache order, each with the markers it holds. */
function wireLayout(body: JsonRecord): { blocks: WireBlock[]; markers: WireMarker[] } {
  const blocks: WireBlock[] = [];
  const markers: WireMarker[] = [];
  const visit = (where: string, block: JsonRecord, deferredTool: boolean) => {
    const holders: [string, JsonRecord][] = [[where, block]];
    // A tool_result's content blocks take their own cache_control.
    recordsOf(block.content).forEach((inner, k) => holders.push([`${where}:${k}`, inner]));
    for (const [at, holder] of holders) {
      if (holder.cache_control === undefined) continue;
      markers.push({
        where: at,
        blockType: typeof holder.type === "string" ? holder.type : "tool",
        ttl: ttlOf(holder.cache_control),
        emptyText: holder.type === "text" && holder.text === "",
        deferredTool,
      });
    }
    blocks.push({
      where,
      type: typeof block.type === "string" ? block.type : "tool",
      text: typeof block.text === "string" ? block.text : undefined,
      key: JSON.stringify(withoutMarkers(block)),
      marked: holders.some(([, holder]) => holder.cache_control !== undefined),
    });
  };
  for (const entry of recordsOf(body.tools)) {
    visit(
      `tool:${typeof entry.name === "string" ? entry.name : JSON.stringify(entry.name)}`,
      entry,
      entry.defer_loading === true
    );
  }
  const system =
    typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system;
  recordsOf(system).forEach((block, i) => visit(`system:${i}`, block, false));
  recordsOf(body.messages).forEach((message, i) => {
    const content =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content;
    recordsOf(content).forEach((block, j) => visit(`msg:${i}:${j}`, block, false));
  });
  return { blocks, markers };
}

/**
 * Each block's lookback position: "the system checks at most 20 positions per breakpoint", and on
 * the Claude API a run of consecutive tool_use blocks counts as one position, and so does a run
 * of consecutive tool_result blocks.
 */
function lookbackPositions(blocks: readonly WireBlock[]): number[] {
  let position = -1;
  return blocks.map((block, i) => {
    const run =
      (block.type === "tool_use" || block.type === "tool_result") &&
      blocks[i - 1]?.type === block.type;
    if (!run) position += 1;
    return position;
  });
}

// ---------------------------------------------------------------------------------------------
// Routes: a model string, its providers config and the wire its SDK speaks, with the two facts
// the model reads. `anthropicCache`: Xum's helpers mark the request for Anthropic's cache.
// `openaiBreakpoint`: the stable block carries OpenAI's explicit breakpoint. Each fact comes from
// the route's authority: cacheStrategy.test.ts's cases, the docs, or a decision.
// ---------------------------------------------------------------------------------------------

type Wire =
  | "anthropic"
  | "bedrock"
  | "google"
  | "openai responses"
  | "openai chat"
  | "openai-compatible"
  /** A wire no law judges (OpenRouter forwards markers; the helpers' laws still hold there). */
  | "none";

interface Route {
  name: string;
  modelString: string;
  /** The backend-resolved route provider, which the OpenAI breakpoint rule reads. */
  routeProvider: string | undefined;
  providersConfig: ProvidersConfigMap | null;
  /** The request-level OpenAI wire format (Settings), read with the stored one. */
  openaiWireFormat?: "responses" | "chatCompletions";
  wire: Wire;
  wireModelId: string;
  anthropicCache: boolean;
  openaiBreakpoint: boolean;
}

const ENTRY = { apiKeySet: true, isEnabled: true, isConfigured: true } as const;
const KEYLESS = { apiKeySet: false, isEnabled: true, isConfigured: true } as const;
const ZDR = { anthropic: { ...ENTRY, disableBetaFeatures: true } } as const;

const anthropicWire = (
  name: string,
  modelString: string,
  providersConfig: ProvidersConfigMap | null
): Route[] => [
  {
    name,
    modelString,
    routeProvider: modelString.slice(0, modelString.indexOf(":")),
    providersConfig,
    wire: "anthropic",
    wireModelId: modelString.slice(modelString.lastIndexOf("/") + 1).replace(/^[^:]*:/, ""),
    anthropicCache: true,
    openaiBreakpoint: false,
  },
  // "rejects all Anthropic-wire routes when disableBetaFeatures is set" (cacheStrategy.test.ts):
  // ZDR proxies reject cache_control.
  {
    name: `${name} with beta features off (ZDR)`,
    modelString,
    routeProvider: modelString.slice(0, modelString.indexOf(":")),
    providersConfig: { ...providersConfig, ...ZDR },
    wire: "anthropic",
    wireModelId: modelString.slice(modelString.lastIndexOf("/") + 1).replace(/^[^:]*:/, ""),
    anthropicCache: false,
    openaiBreakpoint: false,
  },
];

/** Direct OpenAI with API-key auth and no base URL override (cacheStrategy.test.ts). */
const openaiConfig = (overrides: Partial<ProvidersConfigMap[string]> = {}): ProvidersConfigMap => ({
  openai: { ...ENTRY, apiKeySource: "config", ...overrides },
});

const openai = (
  name: string,
  modelString: string,
  openaiBreakpoint: boolean,
  options: {
    routeProvider?: string | null;
    providersConfig?: ProvidersConfigMap | null;
    openaiWireFormat?: "responses" | "chatCompletions";
  } = {}
): Route => {
  const providersConfig =
    options.providersConfig === undefined ? openaiConfig() : options.providersConfig;
  const chat =
    (providersConfig?.openai?.wireFormat ?? options.openaiWireFormat) === "chatCompletions";
  return {
    name,
    modelString,
    routeProvider:
      options.routeProvider === undefined ? "openai" : (options.routeProvider ?? undefined),
    providersConfig,
    ...(options.openaiWireFormat ? { openaiWireFormat: options.openaiWireFormat } : {}),
    wire: chat ? "openai chat" : "openai responses",
    wireModelId: modelString.slice(modelString.indexOf(":") + 1),
    anthropicCache: false,
    openaiBreakpoint,
  };
};

const other = (
  name: string,
  modelString: string,
  providersConfig: ProvidersConfigMap | null,
  wire: Wire,
  anthropicCache: boolean
): Route => ({
  name,
  modelString,
  routeProvider: modelString.slice(0, modelString.indexOf(":")),
  providersConfig,
  wire,
  wireModelId: modelString.slice(modelString.lastIndexOf("/") + 1).replace(/^[^:]*:/, ""),
  anthropicCache,
  openaiBreakpoint: false,
});

const ROUTES: readonly Route[] = [
  // The Anthropic-wire routes: "the direct API, custom Anthropic providers and Coder Anthropic
  // routes" (docs/config/providers.mdx, Prompt cache duration). A Coder instance speaks the wire
  // its metadata type selects, whatever its name (cacheStrategy.test.ts, Coder gateway instances).
  ...anthropicWire("direct Anthropic", "anthropic:claude-opus-5-5", { anthropic: { ...ENTRY } }),
  ...anthropicWire("custom Anthropic provider", "zen:claude-opus-5-5", {
    zen: { ...KEYLESS, isCustom: true, providerType: "anthropic-messages" },
  }),
  ...anthropicWire("Coder Anthropic route", "coder:anthropic/claude-opus-5-5", {
    coder: { ...KEYLESS },
  }),
  // "Without metadata, the name === type default applies" (cacheStrategy.test.ts).
  ...anthropicWire(
    "Coder Anthropic route without a providers config",
    "coder:anthropic/claude-opus-5-5",
    null
  ),
  ...anthropicWire(
    "Coder custom-named Anthropic instance",
    "coder:prod-anthropic/claude-opus-5-5",
    {
      coder: { ...KEYLESS, discoveredProviders: [{ name: "prod-anthropic", type: "anthropic" }] },
    }
  ),
  ...anthropicWire("Coder added Anthropic instance", "coder:team-claude/claude-opus-5-5", {
    coder: { ...KEYLESS, additionalProviders: [{ name: "team-claude", type: "anthropic" }] },
  }),
  // Bedrock reads only its own `cachePoint`, which Xum never sets: ${DECISION}, Bedrock gets no
  // cache points. The helpers mark its request as an Anthropic model's (cacheStrategy.test.ts,
  // "gateway providers routing to Anthropic"); the Bedrock SDK leaves those markers out.
  other("Bedrock Claude", "bedrock:anthropic.claude-opus-5-5", null, "bedrock", true),
  other(
    "Bedrock Claude with beta features off (ZDR)",
    "bedrock:anthropic.claude-opus-5-5",
    ZDR,
    "bedrock",
    false
  ),
  other("OpenRouter Claude", "openrouter:anthropic/claude-opus-5-5", null, "none", true),
  // Not Anthropic models, and routes whose wire is not Anthropic's (cacheStrategy.test.ts).
  other("Google Gemini", "google:gemini-4-neon", null, "google", false),
  other("OpenRouter Llama", "openrouter:meta-llama/llama-3.1", null, "none", false),
  other("OpenRouter GPT", "openrouter:openai/gpt-5.2", null, "none", false),
  other(
    "custom OpenAI-compatible provider serving Claude",
    "zim:claude-opus-5-5",
    { zim: { ...KEYLESS, isCustom: true, providerType: "openai-compatible" } },
    "openai-compatible",
    false
  ),
  other(
    "custom OpenAI Responses provider",
    "zap:gpt-5",
    { zap: { ...KEYLESS, isCustom: true, providerType: "openai-responses" } },
    "openai responses",
    false
  ),
  other(
    "Coder instance named anthropic over an OpenAI-compatible wire",
    "coder:anthropic/gpt-5",
    { coder: { ...KEYLESS, discoveredProviders: [{ name: "anthropic", type: "openai-compat" }] } },
    "openai-compatible",
    false
  ),
  other(
    "Coder unknown instance",
    "coder:unknown-instance/model",
    { coder: { ...KEYLESS } },
    "none",
    false
  ),
  // An empty prefix names no provider (models.ts, isValidModelFormat: the colon comes after at
  // least one character), so no providers entry decides the route, not even one keyed "".
  other(
    "an empty provider prefix",
    ":claude-opus-5-5",
    { "": { ...KEYLESS, isCustom: true, providerType: "anthropic-messages" } },
    "none",
    false
  ),
  // OpenAI's explicit breakpoint: "supported on GPT-5.6 and later; Xum supports only the GPT-6
  // tiers", "only known to work on the official direct OpenAI API with API-key auth"
  // (cacheStrategy.ts, openaiExplicitPromptCachingAvailable), case by case in its tests.
  openai("GPT-6 Astra", "openai:gpt-6-astra", true),
  openai("GPT-6.1 Sol", "openai:gpt-6.1-sol", true),
  openai("GPT-6 Luna", "openai:gpt-6-luna", true),
  openai("a dated GPT-6.1 Sol", "openai:gpt-6.1-sol-2026-09-29", true),
  openai("an alias mapped to GPT-6.1 Sol", "openai:team-sol", true, {
    providersConfig: openaiConfig({
      models: [{ id: "team-sol", mappedToModel: "openai:gpt-6.1-sol" }],
    }),
  }),
  openai("an alias mapped to GPT-5.2", "openai:team-old", false, {
    providersConfig: openaiConfig({
      models: [{ id: "team-old", mappedToModel: "openai:gpt-5.2" }],
    }),
  }),
  openai("an alias mapped to Claude", "openai:team-claude", false, {
    providersConfig: openaiConfig({
      models: [{ id: "team-claude", mappedToModel: "anthropic:claude-opus-4-6" }],
    }),
  }),
  openai("an alias mapped to an unprefixed id", "openai:team-bare", false, {
    providersConfig: openaiConfig({ models: [{ id: "team-bare", mappedToModel: "gpt-6.1-sol" }] }),
  }),
  openai("a raw unprefixed id", "gpt-6.1-sol", false),
  // "rejects raw unprefixed and non-OpenAI-origin model strings" on the openai route
  // (cacheStrategy.test.ts), even when the alias's resolved target is a GPT-6 tier. It names an
  // Anthropic model, so the helpers mark it for Anthropic's cache; no SDK speaks this route.
  {
    name: "an Anthropic-origin alias mapped to GPT-6.1 Sol",
    modelString: "anthropic:team-sol",
    routeProvider: "openai",
    providersConfig: {
      ...openaiConfig(),
      anthropic: { ...ENTRY, models: [{ id: "team-sol", mappedToModel: "openai:gpt-6.1-sol" }] },
    },
    wire: "none",
    wireModelId: "team-sol",
    anthropicCache: true,
    openaiBreakpoint: false,
  },
  openai("an explicit OpenRouter prefix", "openrouter:openai/gpt-6.1-sol", false),
  openai("a Copilot prefix", "github-copilot:gpt-6.1-sol", false),
  ...[
    "openai:gpt-5.2",
    "openai:gpt-5.5",
    "openai:gpt-5.6-sol",
    "openai:gpt-6-sol",
    "openai:gpt-5.61",
  ].map((modelString) => openai(`older or near-miss ${modelString}`, modelString, false)),
  ...[null, "unknown", "openrouter", "github-copilot"].map((routeProvider) =>
    openai(`GPT-6.1 Sol routed by ${String(routeProvider)}`, "openai:gpt-6.1-sol", false, {
      routeProvider,
    })
  ),
  openai("Codex OAuth without an API key", "openai:gpt-6.1-sol", false, {
    providersConfig: openaiConfig({
      apiKeySet: false,
      apiKeySource: undefined,
      codexOauthSet: true,
    }),
  }),
  openai("Codex OAuth beside an API key", "openai:gpt-6.1-sol", false, {
    providersConfig: openaiConfig({ codexOauthSet: true }),
  }),
  openai("Codex OAuth with the API key preferred", "openai:gpt-6.1-sol", true, {
    providersConfig: openaiConfig({ codexOauthSet: true, codexOauthDefaultAuth: "apiKey" }),
  }),
  openai("Codex OAuth with Chat Completions picked", "openai:gpt-6.1-sol", true, {
    providersConfig: openaiConfig({ codexOauthSet: true }),
    openaiWireFormat: "chatCompletions",
  }),
  openai(
    "Codex OAuth with Responses stored over a Chat Completions pick",
    "openai:gpt-6.1-sol",
    false,
    {
      providersConfig: openaiConfig({ codexOauthSet: true, wireFormat: "responses" }),
      openaiWireFormat: "chatCompletions",
    }
  ),
  openai("no providers config", "openai:gpt-6.1-sol", false, { providersConfig: null }),
  openai("no OpenAI entry", "openai:gpt-6.1-sol", false, { providersConfig: {} }),
  ...[
    { baseUrl: "https://api.openai.com/v1" },
    { baseUrl: "https://api.openai.com/v1/" },
    { baseUrl: "https://api.openai.com" },
    { baseUrlResolved: "https://api.openai.com/v1" },
  ].map((overrides) =>
    openai(`official base URL ${JSON.stringify(overrides)}`, "openai:gpt-6.1-sol", true, {
      providersConfig: openaiConfig(overrides),
    })
  ),
  // "https://<hostname>, root or /v1 path, default port, no credentials/query/hash"
  // (isOfficialProviderBaseUrl), and the config-set baseUrl wins over the env-resolved one.
  ...[
    { baseUrl: "https://proxy.example.com/v1" },
    { baseUrl: "http://api.openai.com/v1" },
    { baseUrl: "https://api.openai.com:8443/v1" },
    { baseUrl: "https://user:pass@api.openai.com/v1" },
    { baseUrl: "https://user@api.openai.com/v1" },
    { baseUrl: "https://:pass@api.openai.com/v1" },
    { baseUrl: "https://api.openai.com/v1?beta=1" },
    { baseUrl: "https://api.openai.com/v1#beta" },
    { baseUrl: "https://api.openai.com/v2" },
    { baseUrl: "not a url" },
    { baseUrl: "https://proxy.example.com/v1", baseUrlResolved: "https://api.openai.com/v1" },
    { baseUrlResolved: "http://localhost:11434/v1" },
  ].map((overrides) =>
    openai(`custom base URL ${JSON.stringify(overrides)}`, "openai:gpt-6.1-sol", false, {
      providersConfig: openaiConfig(overrides),
    })
  ),
];

/** The routes where Xum keeps Anthropic's cache: the chats of laws 1 to 4 run on these. */
const CACHING_ROUTES = ROUTES.filter((route) => route.wire === "anthropic" && route.anthropicCache);

// ---------------------------------------------------------------------------------------------
// Chats: each turn's request built as the assembler builds it (turnContextAssembler.ts
// assemblePromptPayload: the cached stable system row, the unmarked volatile row, the history
// with its last message marked, the tools with the last non-deferred one marked), sent through
// the real @ai-sdk/anthropic and the real fetch wrapper with scripted replies. The next turn's
// history is this one's plus the SDK's response messages and a new user row.
// ---------------------------------------------------------------------------------------------

type Thinking = "none" | "signed" | "redacted";
type Extra = "none" | "ephemeral" | "5m" | "1h";
/**
 * A marker that reached the history from upstream (a restored part with its own providerOptions):
 * the SDK passes a part's `anthropic.cacheControl` to the wire as it is, whatever its shape.
 */
type UpstreamMarker =
  | "ephemeral"
  | "ttl 2h"
  | "numeric ttl"
  | "other type"
  | "extra key"
  | "no type";
type UserShape = "text" | "image" | "string" | "texts";

interface ToolSpec {
  kind: "function" | "web_search";
  deferred: boolean;
}
interface UserSpec {
  shape: UserShape;
  /** The number of text parts of a "texts" row. */
  count: number;
}
interface StepSpec {
  calls: number;
  thinking: Thinking;
  text: boolean;
  /** Each call after its own text block, so every call is its own lookback position. */
  interleaved: boolean;
}
interface TurnSpec {
  user: UserSpec;
  steps: StepSpec[];
  final: Thinking;
}
interface ChatHistory {
  route: number;
  /** A request built without Xum's helpers (a side request): only the wrapper marks it. */
  side: boolean;
  agentTtl: Ttl | null;
  globalTtl: Ttl | null;
  /** providers.jsonc `anthropic.modelParameters["*"].cacheControl`, passed through as is. */
  extra: Extra;
  thinking: boolean;
  stable: boolean;
  volatile: boolean;
  /** The turn whose volatile tail changed inside the segment: a system row after its user row. */
  tailChange: number | null;
  tools: ToolSpec[];
  turns: TurnSpec[];
  /** A continuous-compaction prefix swap in the last turn, from request `at` on. */
  swap: { at: number; keepFrom: number } | null;
  /**
   * Each deferred tool keeps the marker it had before tool search deferred it (toolCatalog.ts,
   * withDeferLoading keeps the tool's other Anthropic options). Only the accepted-markers law's
   * chats have one: the helpers hand such a tool to the SDK as it came.
   */
  staleDeferred: boolean;
  /** The first user row opens with a restored part that carries this marker (marker-shape law). */
  upstream: UpstreamMarker | null;
}

interface PlannedTool {
  name: string;
  kind: "function" | "web_search";
  deferred: boolean;
}
interface ChatPlan {
  route: Route;
  side: boolean;
  agentTtl: Ttl | null;
  globalTtl: Ttl | null;
  extra: Extra;
  thinking: boolean;
  stableText: string;
  volatileText: string | null;
  tailText: string | null;
  tailChange: number | null;
  tools: PlannedTool[];
  /** The non-deferred function tools, the ones a scripted reply calls. */
  callable: string[];
  turns: TurnSpec[];
  swap: { at: number; keepFrom: number } | null;
  staleDeferred: boolean;
  upstream: UpstreamMarker | null;
}

const STABLE_TEXT = "You are the stable system prompt.";
const VOLATILE_TEXT = "\n\n[Volatile: context window w:0]";
const MAX_TURNS = 4;
const MAX_STEPS = 3;
const MAX_TOOLS = 5;
/** 20 interleaved calls make one step 40 lookback positions long, past the lookback window. */
const MAX_CALLS = 20;
/** 19 text parts after a one-block answer make a turn 20 positions long. */
const MAX_PARTS = 19;

const ttlArb = fc.constantFrom<Ttl | null>(null, "5m", "1h");
const thinkingArb = fc.constantFrom<Thinking>("none", "signed", "redacted");
const fewOrMany = (few: number, many: number) =>
  fc.oneof(
    { weight: 6, arbitrary: fc.integer({ min: 1, max: few }) },
    { weight: 1, arbitrary: fc.integer({ min: few + 1, max: many }) }
  );
const toolArb: fc.Arbitrary<ToolSpec> = fc.record({
  kind: fc.constantFrom<ToolSpec["kind"]>("function", "function", "function", "web_search"),
  deferred: fc.constantFrom(false, false, true),
});
const userArb: fc.Arbitrary<UserSpec> = fc.record({
  shape: fc.constantFrom<UserShape>("text", "image", "string", "texts"),
  count: fewOrMany(3, MAX_PARTS),
});
const stepArb: fc.Arbitrary<StepSpec> = fc.record({
  calls: fewOrMany(3, MAX_CALLS),
  thinking: thinkingArb,
  text: fc.boolean(),
  interleaved: fc.constantFrom(false, false, false, true),
});
const turnArb: fc.Arbitrary<TurnSpec> = fc.record({
  user: userArb,
  steps: fc.array(stepArb, { maxLength: MAX_STEPS }),
  final: thinkingArb,
});
const chatFields = {
  route: fc.nat({ max: CACHING_ROUTES.length - 1 }),
  side: fc.constantFrom(false, false, false, true),
  agentTtl: ttlArb,
  globalTtl: ttlArb,
  extra: fc.constantFrom<Extra>("none", "none", "ephemeral", "5m", "1h"),
  thinking: fc.boolean(),
  stable: fc.constantFrom(true, true, true, false),
  volatile: fc.boolean(),
  tailChange: fc.option(fc.nat({ max: MAX_TURNS - 1 }), { nil: null }),
  tools: fc.array(toolArb, { maxLength: MAX_TOOLS }),
  turns: fc.array(turnArb, { minLength: 1, maxLength: MAX_TURNS }),
  swap: fc.option(
    fc.record({
      at: fc.integer({ min: 1, max: MAX_STEPS }),
      keepFrom: fc.nat({ max: MAX_STEPS - 1 }),
    }),
    { nil: null }
  ),
};
const chatArb: fc.Arbitrary<ChatHistory> = fc.record({
  ...chatFields,
  staleDeferred: fc.constant(false),
  upstream: fc.constant(null),
});
/** The accepted-markers law's chats: a deferred tool may keep a marker from before. */
const staleDeferredChatArb: fc.Arbitrary<ChatHistory> = fc.record({
  ...chatFields,
  staleDeferred: fc.boolean(),
  upstream: fc.constant(null),
});
/** The marker-shape law's chats: a restored part may bring a marker of any shape. */
const upstreamChatArb: fc.Arbitrary<ChatHistory> = fc.record({
  ...chatFields,
  staleDeferred: fc.constant(false),
  upstream: fc.option(
    fc.constantFrom<UpstreamMarker>(
      "ephemeral",
      "ttl 2h",
      "numeric ttl",
      "other type",
      "extra key",
      "no type"
    ),
    { nil: null }
  ),
});

/**
 * Legality lives here: a reply calls only a non-deferred function tool (a call to a deferred
 * one needs a tool search first), thinking blocks come back only when thinking is on, the
 * assembler keeps a non-empty stable prefix before any volatile tail, a tail row needs a tail,
 * and a swap cuts at a call of the last turn that an earlier request of that turn answered.
 */
function resolveChat(history: ChatHistory): ChatPlan {
  let webSearch = false;
  const tools = history.tools.map((spec, i): PlannedTool => {
    // One web_search at most, and never deferred: a provider tool takes no deferLoading.
    const isWebSearch = spec.kind === "web_search" && !webSearch;
    webSearch ||= isWebSearch;
    return isWebSearch
      ? { name: "web_search", kind: "web_search", deferred: false }
      : { name: `t${i}`, kind: "function", deferred: spec.deferred };
  });
  const callable = tools.filter((t) => t.kind === "function" && !t.deferred).map((t) => t.name);
  const turns = history.turns.map(
    (turn): TurnSpec => ({
      user: turn.user,
      final: history.thinking ? turn.final : "none",
      steps:
        callable.length === 0
          ? []
          : turn.steps.map((step) => ({
              ...step,
              thinking: history.thinking ? step.thinking : "none",
            })),
    })
  );
  const volatile = history.stable && history.volatile;
  const tailChange =
    !history.side && volatile && history.tailChange !== null && history.tailChange < turns.length
      ? history.tailChange
      : null;
  const lastSteps = turns[turns.length - 1].steps.length;
  const swap =
    history.side || history.swap === null || lastSteps === 0
      ? null
      : (() => {
          const at = Math.min(history.swap.at, lastSteps);
          return { at, keepFrom: Math.min(history.swap.keepFrom, at - 1) };
        })();
  return {
    route: CACHING_ROUTES[history.route],
    side: history.side,
    agentTtl: history.agentTtl,
    globalTtl: history.globalTtl,
    extra: history.extra,
    thinking: history.thinking,
    stableText: history.stable ? STABLE_TEXT : "",
    volatileText: volatile ? VOLATILE_TEXT : null,
    tailText: tailChange === null ? null : "\n\n[Volatile: context window w:1]",
    tailChange,
    tools,
    callable,
    turns,
    swap,
    staleDeferred: history.staleDeferred && tools.some((t) => t.deferred),
    upstream: history.upstream,
  };
}

// --- The model ---------------------------------------------------------------------------------

/**
 * The turn's TTL: "A per-agent value ... wins over" the global `cacheTtl`, which "applies to every
 * Anthropic route" (docs/config/providers.mdx, Prompt cache duration); without either, markers
 * honor a TTL set through per-model providerOptions extras (cacheStrategy.ts,
 * getAnthropicCacheTtl), and ${DECISION}: the wire never carries the extra's top-level
 * cache_control, and its TTL is the turn's. Else Anthropic's default, 5m.
 */
function turnTtl(plan: Pick<ChatPlan, "agentTtl" | "globalTtl" | "extra">): Ttl {
  const extraTtl = plan.extra === "5m" || plan.extra === "1h" ? plan.extra : null;
  return plan.agentTtl ?? plan.globalTtl ?? extraTtl ?? "5m";
}

/** The lookback positions a reply adds: thinking, text, and a run of tool_use blocks. */
function replyPositions(step: StepSpec): number {
  const thinking = step.thinking === "none" ? 0 : 1;
  return thinking + (step.interleaved ? 2 * step.calls : (step.text ? 1 : 0) + 1);
}
const userPositions = (user: UserSpec): number =>
  user.shape === "image" ? 2 : user.shape === "texts" ? user.count : 1;
const finalPositions = (final: Thinking): number => (final === "none" ? 1 : 2);

interface PlannedRequest {
  turn: number;
  step: number;
  /** The request sent after a prefix swap: from it on, its turn's requests carry the swap. */
  swapped: boolean;
  /** The lookback positions this request adds to the one before it (none for the first). */
  growth: number | null;
}

/** Every request of the chat in order, with what each adds to the one before it. */
function plannedRequests(plan: ChatPlan): PlannedRequest[] {
  return plan.turns.flatMap((turn, t) =>
    Array.from({ length: turn.steps.length + 1 }, (_, step): PlannedRequest => {
      const last = t === plan.turns.length - 1;
      const growth =
        step > 0
          ? replyPositions(turn.steps[step - 1]) + 1
          : t === 0
            ? null
            : finalPositions(plan.turns[t - 1].final) +
              userPositions(turn.user) +
              (plan.tailChange === t ? 1 : 0);
      return { turn: t, step, swapped: last && plan.swap !== null && step >= plan.swap.at, growth };
    })
  );
}

/** The one tool that must carry the tools marker: the last one that is not deferred. */
const markedToolOf = (plan: ChatPlan): string | null =>
  plan.tools.findLast((t) => !t.deferred)?.name ?? null;

// --- The driver --------------------------------------------------------------------------------

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const toJson = (value: unknown): Json =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as Json);

function userMessage(user: UserSpec, turn: number): ModelMessage {
  switch (user.shape) {
    case "text":
      return { role: "user", content: [{ type: "text", text: `question ${turn}` }] };
    case "image":
      return {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: PNG },
          { type: "text", text: `look at this ${turn}` },
        ],
      };
    case "string":
      return { role: "user", content: `string question ${turn}` };
    case "texts":
      return {
        role: "user",
        content: Array.from({ length: user.count }, (_, k) => ({
          type: "text" as const,
          text: `part ${turn}.${k}`,
        })),
      };
  }
}

const thinkingBlocks = (thinking: Thinking, tag: string): JsonRecord[] =>
  thinking === "signed"
    ? [{ type: "thinking", thinking: `think ${tag}`, signature: `sig-${tag}` }]
    : thinking === "redacted"
      ? [{ type: "redacted_thinking", data: `redacted-${tag}` }]
      : [];

const callId = (turn: number, step: number, k: number) => `call_${turn}_${step}_${k}`;

/** The scripted Anthropic reply content of each request of a turn: its tool steps, then text. */
function turnReplies(plan: ChatPlan, turn: TurnSpec, t: number): JsonRecord[][] {
  return [
    ...turn.steps.map((step, s) => {
      const calls: JsonRecord[] = Array.from({ length: step.calls }, (_, k) => ({
        type: "tool_use",
        id: callId(t, s, k),
        name: plan.callable[k % plan.callable.length],
        input: {},
      }));
      const content = step.interleaved
        ? calls.flatMap((call, k): JsonRecord[] => [
            { type: "text", text: `step ${t}.${s} part ${k}` },
            call,
          ])
        : [...(step.text ? [{ type: "text", text: `step ${t}.${s}` }] : []), ...calls];
      return [...thinkingBlocks(step.thinking, `${t}.${s}`), ...content];
    }),
    [...thinkingBlocks(turn.final, `${t}.final`), { type: "text", text: `answer ${t}` }],
  ];
}

/** A base fetch that records each body and answers each request with the next scripted reply. */
function scriptedAnthropicFetch(replies: JsonRecord[][], bodies: JsonRecord[]): typeof fetch {
  let next = 0;
  const fetchImpl = async (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonRecord);
    const content = replies[Math.min(next, replies.length - 1)];
    next += 1;
    return new Response(
      JSON.stringify({
        id: `msg_${next}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content,
        stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  return Object.assign(fetchImpl, fetch) as typeof fetch;
}

const UPSTREAM_MARKERS: Record<UpstreamMarker, JsonRecord> = {
  ephemeral: { type: "ephemeral" },
  "ttl 2h": { type: "ephemeral", ttl: "2h" },
  "numeric ttl": { type: "ephemeral", ttl: 300 },
  "other type": { type: "persistent", ttl: "1h" },
  "extra key": { type: "ephemeral", ttl: "1h", scope: "global" },
  "no type": { ttl: "5m" },
};

function buildTools(tools: readonly PlannedTool[], staleDeferred = false): Record<string, Tool> {
  const deferredOptions = {
    anthropic: {
      deferLoading: true,
      ...(staleDeferred ? { cacheControl: { type: "ephemeral" } } : {}),
    },
  };
  return Object.fromEntries(
    tools.map((spec): [string, Tool] => [
      spec.name,
      spec.kind === "web_search"
        ? (anthropic.tools.webSearch_20250305({ maxUses: 2 }) as Tool)
        : tool({
            description: `the ${spec.name} tool`,
            inputSchema: jsonSchema({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
            execute: async () => `ran ${spec.name}`,
            ...(spec.deferred ? { providerOptions: deferredOptions } : {}),
          }),
    ])
  );
}

/** The `anthropic.cacheControl` of a providerOptions record, as data. */
function anthropicCacheControlOf(providerOptions: unknown): Json {
  const anthropicOptions = (
    providerOptions as { anthropic?: { cacheControl?: unknown } } | undefined
  )?.anthropic;
  return toJson(anthropicOptions?.cacheControl);
}

const extraOptions = (extra: Extra): Record<string, unknown> =>
  extra === "none"
    ? {}
    : {
        cacheControl:
          extra === "ephemeral" ? { type: "ephemeral" } : { type: "ephemeral", ttl: extra },
      };

const SUMMARY: ModelMessage = {
  role: "user",
  content: [{ type: "text", text: "Summary of the conversation before this point." }],
};

interface RequestObservation {
  turn: number;
  step: number;
  /** The messages the SDK got for this request (after a prefix swap). */
  prompt: Json;
  /** The tools Xum handed to the SDK, each with its `anthropic.cacheControl`. */
  tools: { name: string; cacheControl: Json }[];
  /** The request body Anthropic receives. */
  body: JsonRecord;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** The first user row, opened by a restored part with an upstream marker when the plan has one. */
function firstUserMessage(plan: ChatPlan, turn: TurnSpec): ModelMessage {
  const message = userMessage(turn.user, 0);
  if (plan.upstream === null) return message;
  const restored = {
    type: "text" as const,
    text: "restored context",
    providerOptions: { anthropic: { cacheControl: UPSTREAM_MARKERS[plan.upstream] } },
  };
  const content =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
  return { ...message, content: [restored, ...content] } as ModelMessage;
}

/**
 * Runs the chat turn by turn and records each request's prompt and wire body. The wire TTL is
 * built as providerModelFactory.ts createModel builds it for every Anthropic-wire route: the
 * running agent's TTL, sampled per request, over the configured one. A helper that throws ends
 * the chat with an error, as a turn that throws does.
 */
async function driveChat(plan: ChatPlan, observe: (checkpoint: string, value: unknown) => void) {
  try {
    await runChat(plan, observe);
  } catch (error) {
    observe("chat error", errorText(error));
  }
}

async function runChat(plan: ChatPlan, observe: (checkpoint: string, value: unknown) => void) {
  const { modelString, providersConfig } = plan.route;
  const muxProviderOptions = plan.globalTtl ? { anthropic: { cacheTtl: plan.globalTtl } } : {};
  const anthropicOptions = {
    ...(plan.thinking ? { thinking: { type: "adaptive" } } : {}),
    ...extraOptions(plan.extra),
  };
  // A turn without Anthropic options sends none: the helpers read the record as it comes.
  const providerOptions =
    Object.keys(anthropicOptions).length > 0 ? { anthropic: anthropicOptions } : {};
  // turnRequestBuilder.ts resolves the turn's marker TTL once, from the same inputs, and every
  // later prefix (continuous compaction, refusal fallback) marks with it.
  const markerTtl = resolveTurnAnthropicCacheTtl({
    agentCacheTtl: plan.agentTtl ?? undefined,
    modelString,
    providersConfig: providersConfig ?? {},
    muxProviderOptions,
    providerOptions,
  });
  const wireTtl = wireAnthropicCacheTtl(plan.globalTtl ?? undefined, {
    getAnthropicCacheTtlOverride: () => plan.agentTtl ?? undefined,
  });
  const tools = buildTools(plan.tools, plan.staleDeferred);
  const requestTools = plan.side
    ? tools
    : applyCacheControlToTools(tools, modelString, markerTtl, providersConfig);
  const toolMarkers = Object.entries(requestTools).map(([name, entry]) => ({
    name,
    cacheControl: anthropicCacheControlOf(entry.providerOptions),
  }));
  let history: ModelMessage[] = [];
  for (const [t, turn] of plan.turns.entries()) {
    history = [
      ...history,
      t === 0 ? firstUserMessage(plan, turn) : userMessage(turn.user, t),
      ...(plan.tailChange === t && plan.tailText !== null
        ? [{ role: "system" as const, content: plan.tailText }]
        : []),
    ];
    const cached = plan.side
      ? null
      : createCachedSystemMessage(plan.stableText, modelString, markerTtl, providersConfig);
    const volatileRows: ModelMessage[] =
      plan.volatileText === null ? [] : [{ role: "system", content: plan.volatileText }];
    const conversation = plan.side
      ? history
      : applyCacheControl(history, modelString, markerTtl, providersConfig);
    const messages = cached ? [cached, ...volatileRows, ...conversation] : conversation;
    const systemText = plan.stableText + (plan.volatileText ?? "");
    const system = cached || systemText === "" ? undefined : systemText;
    const swap = t === plan.turns.length - 1 ? plan.swap : null;
    // The swapped prefix (streamManager.ts getPrefixSwapPreparation, then
    // continuousCompactionJournal.ts rebuildContinuousPrefix): the request's system rows, then
    // the summary with one marker at its end. ProviderRequest.ts swapPrefix keeps the messages
    // from the first tail call on, without their markers.
    const prefix = [
      ...requestSystemPrefix(messages),
      ...(supportsAnthropicCache(modelString, providersConfig)
        ? applyCacheControl(stripMessageCacheControl([SUMMARY]), "anthropic:prefix", markerTtl)
        : [SUMMARY]),
    ];
    const swapped = (stepMessages: ModelMessage[]): ModelMessage[] => {
      const firstTail = swap === null ? "" : callId(t, swap.keepFrom, 0);
      const index = stepMessages.findIndex(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === "tool-call" && part.toolCallId === firstTail)
      );
      return index < 0
        ? stepMessages
        : [...prefix, ...stripMessageCacheControl(stepMessages.slice(index))];
    };
    const replies = turnReplies(plan, turn, t);
    const bodies: JsonRecord[] = [];
    const prompts: Json[] = [];
    try {
      const result = await generateText({
        model: createAnthropic({
          apiKey: "oracle",
          fetch: wrapFetchWithAnthropicCacheControl(
            scriptedAnthropicFetch(replies, bodies),
            wireTtl,
            {
              injectCacheControl: true,
            }
          ),
        })(plan.route.wireModelId),
        messages,
        ...(system === undefined ? {} : { system }),
        ...(plan.tools.length > 0 ? { tools: requestTools } : {}),
        providerOptions: providerOptions as never,
        allowSystemInMessages: true,
        stopWhen: stepCountIs(replies.length),
        maxRetries: 0,
        prepareStep: ({ messages: stepMessages, stepNumber }) => {
          const sent =
            swap !== null && stepNumber >= swap.at ? swapped(stepMessages) : stepMessages;
          prompts.push(toJson(sent));
          return { messages: sent };
        },
      });
      history = [...history, ...result.responseMessages];
    } catch (error) {
      observe(`turn ${t} error`, errorText(error));
      return;
    } finally {
      bodies.forEach((body, step) =>
        observe(`turn ${t} request ${step}`, {
          turn: t,
          step,
          prompt: prompts[step] ?? null,
          tools: toolMarkers,
          body,
        } satisfies RequestObservation)
      );
    }
  }
}

const requestsOf = (observations: readonly Observation[]): RequestObservation[] =>
  observations
    .filter((observation) => observation.checkpoint.includes(" request "))
    .map((observation) => observation.value as RequestObservation);

/** A turn that threw is no request at all: every chat law rejects it first. */
function chatError(observations: readonly Observation[], law: string): Verdict | undefined {
  const error = observations.find((observation) => observation.checkpoint.endsWith(" error"));
  return error === undefined
    ? undefined
    : violation(error.checkpoint, `the turn threw ${String(error.value)}`, law);
}

// --- The checks of the chat laws ---------------------------------------------------------------

const ACCEPTED = "accepted markers";
const READS_CACHE = "a growing chat reads its cache";
const PLACEMENT = "stable placement";
const ONE_TTL = "one TTL";

const at = (request: RequestObservation) => `turn ${request.turn} request ${request.step}`;

/** The chat sent every request the plan scripts, in order, or the law cannot judge it. */
function requestCount(plan: ChatPlan, requests: readonly RequestObservation[], law: string) {
  const planned = plannedRequests(plan).length;
  return requests.length === planned
    ? undefined
    : violation("chat", `the chat sent ${requests.length} requests, its script ${planned}`, law);
}

function checkAcceptedMarkers(request: RequestObservation): Verdict {
  const { markers } = wireLayout(request.body);
  if (request.body.cache_control !== undefined) {
    return violation(
      at(request),
      `the body carries a top-level cache_control ${JSON.stringify(request.body.cache_control)} beside ${markers.length} block markers`,
      ACCEPTED
    );
  }
  if (markers.length > 4) {
    return violation(
      at(request),
      `${markers.length} blocks carry cache_control (${markers.map((m) => m.where).join(", ")}), where Anthropic accepts 4`,
      ACCEPTED
    );
  }
  let fiveMinutes: WireMarker | undefined;
  for (const marker of markers) {
    if (marker.blockType === "thinking" || marker.blockType === "redacted_thinking") {
      return violation(
        at(request),
        `${marker.where}, a ${marker.blockType} block, carries a marker`,
        ACCEPTED
      );
    }
    if (marker.emptyText) {
      return violation(
        at(request),
        `${marker.where}, an empty text block, carries a marker`,
        ACCEPTED
      );
    }
    if (marker.deferredTool) {
      return violation(at(request), `${marker.where}, a deferred tool, carries a marker`, ACCEPTED);
    }
    if (marker.ttl === "1h" && fiveMinutes !== undefined) {
      return violation(
        at(request),
        `the 1h marker on ${marker.where} follows the 5m marker on ${fiveMinutes.where}`,
        ACCEPTED
      );
    }
    if (marker.ttl === "5m") fiveMinutes ??= marker;
  }
  return pass;
}

/** The markers Xum put in a prompt: message-level and part-level `anthropic.cacheControl`. */
function promptMarkers(prompt: Json): { where: string; cacheControl: Json }[] {
  return recordsOf(prompt)
    .flatMap((message, i) => [
      { where: `prompt:${i}`, cacheControl: anthropicCacheControlOf(message.providerOptions) },
      ...recordsOf(message.content).map((part, j) => ({
        where: `prompt:${i}:${j}`,
        cacheControl: anthropicCacheControlOf(part.providerOptions),
      })),
    ])
    .filter((marker) => marker.cacheControl !== null);
}

function checkReadsCache(plan: ChatPlan, requests: readonly RequestObservation[]): Verdict {
  const planned = plannedRequests(plan);
  for (let i = 1; i < requests.length; i++) {
    const growth = planned[i].growth;
    // A swap starts a new prefix, and a request that adds 20 positions or more is out of reach.
    if (growth === null || growth >= 20 || (planned[i].swapped && !planned[i - 1].swapped))
      continue;
    const earlier = wireLayout(requests[i - 1].body).blocks;
    const later = wireLayout(requests[i].body).blocks;
    const write = earlier.findLastIndex((block) => block.marked);
    if (write < 0) {
      return violation(
        at(requests[i - 1]),
        "the request carries no marker, so it writes no cache entry",
        READS_CACHE
      );
    }
    const changed = earlier
      .slice(0, write + 1)
      .findIndex((block, j) => later[j]?.key !== block.key);
    if (changed >= 0) {
      return violation(
        at(requests[i]),
        `block ${changed} (${earlier[changed].where}) differs from the request before it, inside its cached prefix`,
        READS_CACHE
      );
    }
    const positions = lookbackPositions(later);
    const reads = later.some(
      (block, j) => block.marked && j >= write && positions[j] - positions[write] <= 19
    );
    if (!reads) {
      return violation(
        at(requests[i]),
        `no marker within 19 lookback positions after ${earlier[write].where}, the last write of the request before it`,
        READS_CACHE
      );
    }
  }
  return pass;
}

function checkPlacement(plan: ChatPlan, request: RequestObservation): Verdict {
  const { blocks } = wireLayout(request.body);
  const volatileTexts = [plan.volatileText, plan.tailText].filter((text) => text !== null);
  if (!plan.side && plan.stableText !== "") {
    const system = blocks.filter((block) => block.where.startsWith("system:"));
    const stable = system.find((block) => block.text === plan.stableText);
    if (stable?.marked !== true) {
      return violation(
        at(request),
        `the stable system block is ${stable ? "unmarked" : "missing"}`,
        PLACEMENT
      );
    }
    const volatile = system.find(
      (block) => block.marked && volatileTexts.includes(block.text ?? "")
    );
    if (volatile) {
      return violation(
        at(request),
        `the volatile system block ${volatile.where} carries a marker`,
        PLACEMENT
      );
    }
    for (const message of recordsOf(request.prompt)) {
      if (message.role !== "system") continue;
      const marked = anthropicCacheControlOf(message.providerOptions) !== null;
      if (message.content === plan.stableText && !marked) {
        return violation(
          at(request),
          "the stable system row Xum hands to the SDK is unmarked",
          PLACEMENT
        );
      }
      if (request.step === 0 && message.content === plan.volatileText && marked) {
        return violation(
          at(request),
          "the volatile system row Xum hands to the SDK carries a marker",
          PLACEMENT
        );
      }
    }
  }
  const expected = markedToolOf(plan);
  const wireTools = blocks.filter((block) => block.where.startsWith("tool:") && block.marked);
  const wireNames = wireTools.map((block) => block.where.slice("tool:".length));
  if (JSON.stringify(wireNames) !== JSON.stringify(expected === null ? [] : [expected])) {
    return violation(
      at(request),
      `the marked tools are [${wireNames.join(", ")}], where the last non-deferred tool is ${expected ?? "none"}`,
      PLACEMENT
    );
  }
  const promptNames = request.tools
    .filter((entry) => entry.cacheControl !== null)
    .map((entry) => entry.name);
  if (
    !plan.side &&
    JSON.stringify(promptNames) !== JSON.stringify(expected === null ? [] : [expected])
  ) {
    return violation(
      at(request),
      `Xum hands the SDK the marked tools [${promptNames.join(", ")}], where the last non-deferred tool is ${expected ?? "none"}`,
      PLACEMENT
    );
  }
  return pass;
}

function checkOneTtl(ttl: Ttl, request: RequestObservation): Verdict {
  const wire = wireLayout(request.body).markers.map((marker) => ({
    where: marker.where,
    ttl: marker.ttl,
  }));
  if (request.body.cache_control !== undefined) {
    wire.push({ where: "top-level cache_control", ttl: ttlOf(request.body.cache_control) });
  }
  const prompt = [
    ...promptMarkers(request.prompt),
    ...request.tools
      .filter((entry) => entry.cacheControl !== null)
      .map((entry) => ({ where: `prompt tool ${entry.name}`, cacheControl: entry.cacheControl })),
  ].map((marker) => ({ where: marker.where, ttl: ttlOf(marker.cacheControl) }));
  const wrong = [...wire, ...prompt].find((marker) => marker.ttl !== ttl);
  return wrong === undefined
    ? pass
    : violation(
        at(request),
        `${wrong.where} carries ttl ${wrong.ttl}, where the turn's TTL is ${ttl}`,
        ONE_TTL
      );
}

/** Runs one chat law's check over every request, after the shared failures. */
function checkChat(
  plan: ChatPlan,
  observations: readonly Observation[],
  law: string,
  check: (requests: readonly RequestObservation[]) => Verdict
): Verdict {
  const requests = requestsOf(observations);
  return chatError(observations, law) ?? requestCount(plan, requests, law) ?? check(requests);
}

const eachRequest =
  (check: (request: RequestObservation) => Verdict) =>
  (requests: readonly RequestObservation[]): Verdict => {
    for (const request of requests) {
      const verdict = check(request);
      if (verdict.kind !== "pass") return verdict;
    }
    return pass;
  };

// --- Constructed chats -------------------------------------------------------------------------

const FN: ToolSpec = { kind: "function", deferred: false };
const DEFERRED: ToolSpec = { kind: "function", deferred: true };
const WEB: ToolSpec = { kind: "web_search", deferred: false };
const STEP: StepSpec = { calls: 1, thinking: "none", text: false, interleaved: false };
const TEXT_USER: UserSpec = { shape: "text", count: 1 };
const turnOf = (
  steps: StepSpec[] = [],
  user: UserSpec = TEXT_USER,
  final: Thinking = "none"
): TurnSpec => ({
  user,
  steps,
  final,
});
/** A chat the assembler builds, with a non-empty stable prefix. */
const assembled = (base: ChatHistory, change: Partial<ChatHistory>): ChatHistory => ({
  ...base,
  side: false,
  stable: true,
  swap: null,
  tailChange: null,
  ...change,
});

const CHAT_RUNS = { runs: 25, fixedSeeds: [1], bases: 2 } as const;

const chatReach = (plan: ChatPlan): string[] => [
  ...(plan.extra === "none" ? [] : ["cacheControl extra"]),
  ...(plan.turns.some((turn) => turn.steps.length > 0) ? ["tool step"] : []),
  ...(plan.swap !== null ? ["swap"] : []),
  ...(plan.swap !== null && plan.tailChange !== null ? ["swap after a tail row"] : []),
  ...(plan.side ? ["side request"] : []),
  ...(plan.thinking &&
  plan.turns.some(
    (turn) => turn.final !== "none" || turn.steps.some((step) => step.thinking !== "none")
  )
    ? ["thinking"]
    : []),
];

oracleProperty({
  id: "cache-strategy-accepted-markers",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#getAnthropicCacheTtl",
    "src/common/utils/ai/cacheStrategy.ts#resolveTurnAnthropicCacheTtl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      "For every Anthropic-wire body, at every step of every turn on any config: explicit markers plus a top-level marker number at most 4; with a top-level marker there are at most 3 explicit ones; no marker sits on a thinking, redacted-thinking or empty text block, or on a deferred tool; no 1h marker follows a 5m one; a top-level marker never follows an explicit last-block marker of another TTL. The wire never carries a top-level cache_control.",
    authority: `${CACHING_DOC}: "You can define up to 4 cache breakpoints", "the automatic cache breakpoint uses one of the 4 available breakpoint slots", thinking blocks "cannot be cached directly with cache_control", "Empty text blocks cannot be cached", and longer TTL entries must appear before shorter ones. Commit f3a272240 (#3112): "A maximum of 4 blocks with cache_control may be provided. Found 5." Commit b7ecd1663 (#5266): cache_control on a deferred tool returns a 400. cacheStrategy.ts, applyCacheControlToTools: Anthropic's 4-breakpoint limit. ${DECISION}: the wire never carries a top-level cache_control; Xum strips it and uses the extra's TTL as the turn's TTL.`,
    limits:
      "The docs do not say whether a marker on thinking or on empty text is a 400 or is ignored. A request never ends with an assistant message here, and the assembler drops empty text parts before marking, so neither carries the newest marker. Messages API bodies only: no route sends the SDK's prompt form through the wrapper.",
  },
  histories: {
    arbitrary: staleDeferredChatArb,
    ...CHAT_RUNS,
    states: [
      "cacheControl extra",
      "tool step",
      "swap after a tail row",
      "side request",
      "thinking",
      "stale deferred marker",
    ],
    measured: ["swap"],
    constructed: [
      {
        name: "the cacheControl extra before a tool step",
        enters: ["cacheControl extra", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, { extra: "1h", tools: [FN, FN], turns: [turnOf([STEP, STEP])] }),
      },
      {
        name: "a tail row before a prefix swap",
        enters: ["swap after a tail row", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, {
            volatile: true,
            tailChange: 0,
            extra: "none",
            tools: [FN, FN],
            turns: [turnOf([STEP, STEP])],
            swap: { at: 1, keepFrom: 0 },
          }),
      },
      {
        name: "a side request with tools",
        enters: ["side request", "tool step"],
        build: (base): ChatHistory => ({
          ...base,
          side: true,
          tools: [FN, DEFERRED],
          turns: [turnOf([STEP]), turnOf()],
        }),
      },
      {
        name: "deferred tools that kept a marker",
        enters: ["stale deferred marker", "tool step", "cacheControl extra"],
        build: (base): ChatHistory =>
          assembled(base, {
            staleDeferred: true,
            extra: "5m",
            tools: [FN, DEFERRED, DEFERRED],
            turns: [turnOf([STEP])],
          }),
      },
      {
        name: "only deferred tools, each with a marker it kept",
        enters: ["stale deferred marker", "cacheControl extra"],
        build: (base): ChatHistory =>
          assembled(base, {
            staleDeferred: true,
            extra: "1h",
            tools: [DEFERRED, DEFERRED],
            turns: [turnOf(), turnOf()],
          }),
      },
      {
        name: "thinking between tool steps",
        enters: ["thinking", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, {
            thinking: true,
            extra: "none",
            tools: [FN],
            turns: [
              turnOf(
                [
                  { ...STEP, thinking: "signed", text: true },
                  { ...STEP, thinking: "redacted" },
                ],
                TEXT_USER,
                "signed"
              ),
              turnOf(),
            ],
          }),
      },
    ],
  },
  resolve: resolveChat,
  reached: (plan) => [...chatReach(plan), ...(plan.staleDeferred ? ["stale deferred marker"] : [])],
  // The documented budget is the model: the check needs nothing the plan predicts.
  model: () => ({ breakpoints: 4 }),
  driver: driveChat,
  check: (plan, observations) =>
    checkChat(plan, observations, ACCEPTED, eachRequest(checkAcceptedMarkers)),
  calibrations: [
    {
      name: "a top-level marker beside the block markers",
      law: ACCEPTED,
      difference: "top-level cache_control",
      history: { constructed: "thinking between tool steps" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "turn 0 request 1"
            ? {
                ...observation,
                value: {
                  ...(observation.value as RequestObservation),
                  body: {
                    ...(observation.value as RequestObservation).body,
                    cache_control: { type: "ephemeral" },
                  },
                },
              }
            : observation
        ),
    },
    {
      name: "a deferred tool's marker left on the wire",
      law: ACCEPTED,
      difference: "a deferred tool",
      history: { constructed: "deferred tools that kept a marker" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const deferred = recordsOf(request.body.tools).find(
            (entry) => entry.defer_loading === true
          );
          if (deferred) deferred.cache_control = { type: "ephemeral" };
          return { ...observation, value: request };
        }),
    },
    {
      name: "a marker on a thinking block",
      law: ACCEPTED,
      difference: "a thinking block",
      history: { constructed: "thinking between tool steps" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "turn 0 request 1") return observation;
          const request = structuredClone(observation.value as RequestObservation);
          // The newest block's marker moves onto the thinking block, so the count stays at 4.
          const blocks = recordsOf(request.body.messages).flatMap((message) =>
            recordsOf(message.content)
          );
          const thinking = blocks.find((block) => block.type === "thinking");
          const newest = blocks.at(-1);
          if (thinking && newest) {
            thinking.cache_control = newest.cache_control ?? { type: "ephemeral" };
            delete newest.cache_control;
          }
          return { ...observation, value: request };
        }),
    },
  ],
});

oracleProperty({
  id: "cache-strategy-growing-chat-reads-cache",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#getAnthropicCacheTtl",
    "src/common/utils/ai/cacheStrategy.ts#resolveTurnAnthropicCacheTtl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      "For every consecutive pair of requests of a chat where the later request extends the earlier one by fewer than 20 lookback positions, the later request keeps the earlier request's blocks up to its last marker byte for byte (markers aside), and it has a marker at most 19 positions after that point. A prefix-swap step is exempt, and the law restarts at it.",
    authority: `${CACHING_DOC}: "the system checks at most 20 positions per breakpoint", a run of consecutive tool_use blocks (and of tool_result blocks) is one position, and the final block works "as long as each turn adds fewer than 20 blocks". cacheStrategy.ts, applyCacheControl: "Adds a cache marker to the last message so the entire conversation is cached."`,
    limits: `${DECISION}: growth of 20 or more lookback positions between two requests is outside the law. ${DECISION}: the next turn is built from the SDK's response messages; that the real history rebuild repeats those bytes belongs to the request-byte-parity oracle. A swap happens only in a chat's last turn: the turn after it rebuilds from the journal.`,
  },
  histories: {
    arbitrary: chatArb,
    ...CHAT_RUNS,
    states: [
      "tool step",
      "lookback edge",
      "past the lookback window",
      "swap",
      "turn after a tool turn",
    ],
    measured: ["side request", "thinking", "cacheControl extra", "swap after a tail row"],
    constructed: [
      {
        name: "a user row at the lookback edge",
        enters: ["lookback edge"],
        build: (base): ChatHistory =>
          assembled(base, {
            thinking: false,
            tools: [FN],
            turns: [turnOf(), turnOf([], { shape: "texts", count: MAX_PARTS - 1 })],
          }),
      },
      {
        name: "a user row one past the lookback edge",
        enters: ["past the lookback window"],
        build: (base): ChatHistory =>
          assembled(base, {
            thinking: false,
            tools: [FN],
            turns: [turnOf(), turnOf([], { shape: "texts", count: MAX_PARTS })],
          }),
      },
      {
        name: "twenty interleaved calls before the next turn",
        enters: ["past the lookback window", "tool step", "turn after a tool turn"],
        build: (base): ChatHistory =>
          assembled(base, {
            thinking: false,
            tools: [FN],
            turns: [turnOf([{ ...STEP, calls: MAX_CALLS, interleaved: true }]), turnOf()],
          }),
      },
      {
        name: "ten interleaved calls before the next turn",
        enters: ["past the lookback window", "tool step", "turn after a tool turn"],
        build: (base): ChatHistory =>
          assembled(base, {
            thinking: false,
            tools: [FN],
            turns: [turnOf([{ ...STEP, calls: 10, interleaved: true }]), turnOf()],
          }),
      },
      {
        name: "a prefix swap in a three-step turn",
        enters: ["swap", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, {
            tools: [FN],
            turns: [turnOf([STEP, STEP, STEP])],
            swap: { at: 2, keepFrom: 1 },
          }),
      },
      {
        name: "a tool turn after a tool turn",
        enters: ["turn after a tool turn", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, {
            tools: [FN, FN],
            turns: [turnOf([STEP, { ...STEP, calls: 3, text: true }]), turnOf([STEP])],
          }),
      },
    ],
  },
  resolve: resolveChat,
  reached: (plan) => {
    const requests = plannedRequests(plan);
    return [
      ...chatReach(plan),
      ...(requests.some((request) => request.growth === 19) ? ["lookback edge"] : []),
      ...(requests.some((request) => (request.growth ?? 0) >= 20)
        ? ["past the lookback window"]
        : []),
      ...(plan.turns.some((_, t) => t > 0 && plan.turns[t - 1].steps.length > 0)
        ? ["turn after a tool turn"]
        : []),
    ];
  },
  model: plannedRequests,
  driver: driveChat,
  check: (plan, observations) =>
    checkChat(plan, observations, READS_CACHE, (requests) => checkReadsCache(plan, requests)),
  calibrations: [
    {
      name: "the wrapper's newest-block marker dropped",
      law: READS_CACHE,
      history: { constructed: "ten interleaved calls before the next turn" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const last = recordsOf(recordsOf(request.body.messages).at(-1)?.content).at(-1);
          if (last) delete last.cache_control;
          return { ...observation, value: request };
        }),
    },
  ],
});

oracleProperty({
  id: "cache-strategy-stable-placement",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#getAnthropicCacheTtl",
    "src/common/utils/ai/cacheStrategy.ts#resolveTurnAnthropicCacheTtl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      "For every request with a non-empty stable system block, that block is marked and the volatile tail is not. With at least one non-deferred tool, exactly one tool is marked: the last non-deferred one. Both hold on the wire and in the request Xum hands to the SDK.",
    authority:
      'turnContextAssembler.ts, AssemblePromptPayloadOptions.volatileSystemSuffixLength: cache-marking providers get the volatile tail "as a separate system block after the cached stable block, so a tail change leaves the stable prefix cached (#5251)", and assemblePromptPayload: "Uncached trailing block: the stable block keeps the cache breakpoint." cacheStrategy.ts, applyCacheControlToTools: one breakpoint on the "Last non-deferred tool only"; "Anthropic rejects cache_control on a defer_loading tool (#5262)".',
    limits:
      "A request built without Xum's helpers (a side request) has one system prompt and no stable block: only its tools are judged. A tail row that a turn places after its user row is part of the conversation: it may carry the conversation's marker while it is the last message.",
  },
  histories: {
    arbitrary: chatArb,
    ...CHAT_RUNS,
    states: [
      "deferred tools only",
      "web_search last",
      "deferred tool last",
      "swap after a tail row",
      "side request",
      "volatile tail",
    ],
    measured: ["tool step", "swap", "cacheControl extra", "thinking"],
    constructed: [
      {
        name: "only deferred tools",
        enters: ["deferred tools only"],
        build: (base): ChatHistory =>
          assembled(base, { tools: [DEFERRED, DEFERRED], turns: [turnOf(), turnOf()] }),
      },
      {
        name: "web_search last",
        enters: ["web_search last"],
        build: (base): ChatHistory =>
          assembled(base, { tools: [FN, WEB], turns: [turnOf([STEP])] }),
      },
      {
        name: "a deferred tool after web_search",
        enters: ["deferred tool last", "web_search last"],
        build: (base): ChatHistory =>
          assembled(base, { tools: [FN, WEB, DEFERRED], turns: [turnOf([STEP])] }),
      },
      {
        name: "a tail row before a prefix swap",
        enters: ["swap after a tail row", "volatile tail"],
        build: (base): ChatHistory =>
          assembled(base, {
            volatile: true,
            tailChange: 0,
            tools: [FN, FN],
            turns: [turnOf([STEP, STEP])],
            swap: { at: 1, keepFrom: 0 },
          }),
      },
      {
        name: "a side request with tools",
        enters: ["side request"],
        build: (base): ChatHistory => ({
          ...base,
          side: true,
          tools: [FN, FN, DEFERRED],
          turns: [turnOf([STEP])],
        }),
      },
      {
        name: "a volatile tail that changes in the second turn",
        enters: ["volatile tail"],
        build: (base): ChatHistory =>
          assembled(base, {
            volatile: true,
            tailChange: 1,
            tools: [FN],
            turns: [turnOf([STEP]), turnOf([STEP])],
          }),
      },
    ],
  },
  resolve: resolveChat,
  reached: (plan) => {
    const last = plan.tools.at(-1);
    return [
      ...chatReach(plan),
      ...(plan.tools.length > 0 && plan.tools.every((t) => t.deferred)
        ? ["deferred tools only"]
        : []),
      ...(plan.tools.findLast((t) => !t.deferred)?.kind === "web_search"
        ? ["web_search last"]
        : []),
      ...(last?.deferred === true && plan.tools.some((t) => !t.deferred)
        ? ["deferred tool last"]
        : []),
      ...(plan.volatileText !== null && !plan.side ? ["volatile tail"] : []),
    ];
  },
  model: (plan) => ({ stable: plan.stableText, markedTool: markedToolOf(plan) }),
  driver: driveChat,
  check: (plan, observations) =>
    checkChat(
      plan,
      observations,
      PLACEMENT,
      eachRequest((request) => checkPlacement(plan, request))
    ),
  calibrations: [
    {
      name: "a marker on the volatile system block",
      law: PLACEMENT,
      difference: "volatile system block",
      history: { constructed: "a volatile tail that changes in the second turn" },
      corrupt: (trace, plan) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const block = recordsOf(request.body.system).find(
            (entry) => entry.text === plan.volatileText
          );
          if (block) block.cache_control = { type: "ephemeral" };
          return { ...observation, value: request };
        }),
    },
  ],
});

oracleProperty({
  id: "cache-strategy-one-ttl",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#getAnthropicCacheTtl",
    "src/common/utils/ai/cacheStrategy.ts#resolveTurnAnthropicCacheTtl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      "For every request, every marker, top-level included, carries the turn's TTL: the running agent's on a cache-capable model, else anthropic.cacheTtl, else the extra's cacheControl.ttl, else 5m. That holds on the wire and in the request Xum hands to the SDK, swapped prefixes included.",
    authority: `docs/config/providers.mdx, Prompt cache duration: the global value "applies to every Anthropic route", and "A per-agent value ... wins over it"; docs/agents/index.mdx, Prompt cache duration. cacheStrategy.ts, getAnthropicCacheTtl: "Users can set cacheControl.ttl through per-model providerOptions extras (modelParameters), so manual cache markers must honor it when the dedicated mux-level anthropic.cacheTtl setting is unset", and resolveTurnAnthropicCacheTtl: later prefixes use it "so no 1h marker follows a 5m one". ${CACHING_DOC}: the default TTL is 5 minutes. ${DECISION}: Xum uses the extra's TTL as the turn's TTL.`,
    limits: "Anthropic-wire routes with caching on; under ZDR no marker reaches the wire.",
  },
  histories: {
    arbitrary: chatArb,
    ...CHAT_RUNS,
    states: ["agent TTL", "global TTL", "extra TTL", "swap", "side request"],
    measured: ["tool step", "cacheControl extra", "swap after a tail row", "thinking"],
    constructed: [
      {
        name: "the agent's 5m over a global and an extra 1h",
        enters: ["agent TTL"],
        build: (base): ChatHistory =>
          assembled(base, {
            agentTtl: "5m",
            globalTtl: "1h",
            extra: "1h",
            tools: [FN],
            turns: [turnOf([STEP])],
          }),
      },
      {
        name: "the global 1h",
        enters: ["global TTL"],
        build: (base): ChatHistory =>
          assembled(base, {
            agentTtl: null,
            globalTtl: "1h",
            extra: "none",
            tools: [FN],
            turns: [turnOf([STEP]), turnOf()],
          }),
      },
      {
        name: "the extra's 1h alone",
        enters: ["extra TTL"],
        build: (base): ChatHistory =>
          assembled(base, {
            agentTtl: null,
            globalTtl: null,
            extra: "1h",
            tools: [FN],
            turns: [turnOf([STEP])],
          }),
      },
      {
        name: "a prefix swap in an agent's 1h turn",
        enters: ["swap", "agent TTL"],
        build: (base): ChatHistory =>
          assembled(base, {
            agentTtl: "1h",
            tools: [FN],
            turns: [turnOf([STEP, STEP])],
            swap: { at: 1, keepFrom: 0 },
          }),
      },
      {
        name: "a side request under a global 1h",
        enters: ["side request", "global TTL"],
        build: (base): ChatHistory => ({
          ...base,
          side: true,
          agentTtl: null,
          globalTtl: "1h",
          tools: [FN],
          turns: [turnOf([STEP])],
        }),
      },
    ],
  },
  resolve: resolveChat,
  reached: (plan) => [
    ...chatReach(plan),
    ...(plan.agentTtl !== null ? ["agent TTL"] : []),
    ...(plan.agentTtl === null && plan.globalTtl !== null ? ["global TTL"] : []),
    ...(plan.agentTtl === null &&
    plan.globalTtl === null &&
    (plan.extra === "5m" || plan.extra === "1h")
      ? ["extra TTL"]
      : []),
  ],
  model: turnTtl,
  driver: driveChat,
  check: (plan, observations, ttl) =>
    checkChat(
      plan,
      observations,
      ONE_TTL,
      eachRequest((request) => checkOneTtl(ttl, request))
    ),
  calibrations: [
    {
      name: "a 5m newest marker in a 1h turn",
      law: ONE_TTL,
      difference: "where the turn's TTL is 1h",
      history: { constructed: "the global 1h" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const last = recordsOf(recordsOf(request.body.messages).at(-1)?.content).at(-1);
          if (last) last.cache_control = { type: "ephemeral" };
          return { ...observation, value: request };
        }),
    },
  ],
});

// --- Marker shape -----------------------------------------------------------------------------

const SHAPE = "marker shape";
const ANTHROPIC_MARKER_KEYS: ReadonlySet<string> = new Set(["cache_control"]);

/** `{ type: "ephemeral" }` with an optional ttl of 5m or 1h, and no other key. */
const isAnthropicMarker = (value: Json): boolean =>
  isJsonRecord(value) &&
  value.type === "ephemeral" &&
  Object.keys(value).every((key) => key === "type" || key === "ttl") &&
  (value.ttl === undefined || value.ttl === "5m" || value.ttl === "1h");

function checkMarkerShape(request: RequestObservation): Verdict {
  const wrong = keyValues(request.body, ANTHROPIC_MARKER_KEYS).find(
    (marker) => !isAnthropicMarker(marker.value)
  );
  return wrong === undefined
    ? pass
    : violation(
        at(request),
        `${wrong.where} is ${JSON.stringify(wrong.value)}, not { type: "ephemeral" } with a 5m or 1h ttl at most`,
        SHAPE
      );
}

/** No TTL source for the turn: the agent's, the global one and the extra's are all unset. */
const noTurnTtl = (plan: ChatPlan): boolean =>
  plan.agentTtl === null && plan.globalTtl === null && plan.extra !== "5m" && plan.extra !== "1h";

oracleProperty({
  id: "cache-strategy-marker-shape",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#resolveTurnAnthropicCacheTtl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      'For every Anthropic-wire body, at every step of every turn on any config, whatever markers reached it: every Anthropic marker on the wire is `{type: "ephemeral"}` with an optional `ttl` of `"5m"` or `"1h"`, and nothing else.',
    authority: `${CACHING_DOC}: "\`ephemeral\` is the only supported cache type, which by default has a 5-minute lifetime", and "To use the extended cache, include \`ttl\` in the \`cache_control\` definition" ("ttl": "1h"); @ai-sdk/anthropic's providerOptions schema: cacheControl is { type: "ephemeral", ttl?: "5m" | "1h" }. ${DELEGATED_DECISION}: every Anthropic marker on the wire is {type: "ephemeral"} with an optional ttl of "5m" or "1h", and nothing else.`,
    limits:
      "Which TTL a marker carries is the one-TTL law's; this law judges its shape. An upstream marker comes in on a restored part of the first user row, which the SDK passes to the wire as it is; the SDK validates a request-level marker itself.",
  },
  histories: {
    arbitrary: upstreamChatArb,
    ...CHAT_RUNS,
    states: ["upstream marker", "upstream marker without a turn TTL", "tool step"],
    measured: ["cacheControl extra", "swap", "swap after a tail row", "side request", "thinking"],
    constructed: [
      {
        name: "a restored part with a marker of another type before a tool step",
        enters: ["upstream marker", "tool step"],
        build: (base): ChatHistory =>
          assembled(base, {
            upstream: "other type",
            globalTtl: "1h",
            tools: [FN],
            turns: [turnOf([STEP]), turnOf()],
          }),
      },
      {
        name: "a restored part with a 2h marker and no turn TTL",
        enters: ["upstream marker", "upstream marker without a turn TTL"],
        build: (base): ChatHistory =>
          assembled(base, {
            upstream: "ttl 2h",
            agentTtl: null,
            globalTtl: null,
            extra: "none",
            turns: [turnOf(), turnOf()],
          }),
      },
      {
        name: "a restored part with an extra key under the agent's TTL",
        enters: ["upstream marker"],
        build: (base): ChatHistory =>
          assembled(base, { upstream: "extra key", agentTtl: "5m", turns: [turnOf()] }),
      },
    ],
  },
  resolve: resolveChat,
  reached: (plan) => [
    ...chatReach(plan),
    ...(plan.upstream !== null ? ["upstream marker"] : []),
    ...(plan.upstream !== null && noTurnTtl(plan) ? ["upstream marker without a turn TTL"] : []),
  ],
  // Anthropic's documented marker shape is the model: the check needs nothing the plan predicts.
  model: () => ({ type: "ephemeral", ttls: ["5m", "1h"] }),
  driver: driveChat,
  check: (plan, observations) =>
    checkChat(plan, observations, SHAPE, eachRequest(checkMarkerShape)),
  calibrations: [
    {
      name: "a newest-block marker of another type",
      law: SHAPE,
      difference: 'not { type: "ephemeral" }',
      history: { constructed: "a restored part with an extra key under the agent's TTL" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const last = recordsOf(recordsOf(request.body.messages).at(-1)?.content).at(-1);
          if (last) last.cache_control = { type: "persistent" };
          return { ...observation, value: request };
        }),
    },
    {
      name: "a 2h ttl on the stable block",
      law: SHAPE,
      difference: '"ttl":"2h"',
      history: { constructed: "a restored part with an extra key under the agent's TTL" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (!observation.checkpoint.includes(" request ")) return observation;
          const request = structuredClone(observation.value as RequestObservation);
          const stable = recordsOf(request.body.system)[0];
          if (stable) stable.cache_control = { type: "ephemeral", ttl: "2h" };
          return { ...observation, value: request };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Routes where caching is off: one request per route, built as the assembler builds it, with
// two markers added upstream (a user part marked before the helpers ran, and the extra), sent
// through the route's own SDK to a fetch that records the body and answers 500. Every route of
// the table runs, in three shapes, so each route's eligibility is checked case by case.
// ---------------------------------------------------------------------------------------------

/** Every route whose wire a law judges, except the Anthropic routes that keep the cache. */
const OFF_ROUTES = ROUTES.filter(
  (route) => route.wire !== "none" && !(route.wire === "anthropic" && route.anthropicCache)
);

type OffRouteShape = "rich" | "stable only" | "bare";
interface OffRouteHistory {
  route: number;
  shape: OffRouteShape;
}
interface OffRoutePlan {
  route: Route;
  shape: OffRouteShape;
  stableText: string;
  volatileText: string | null;
  /** The user row carries an Anthropic marker from upstream. */
  upstream: boolean;
  extra: Extra;
  ttl: Ttl | null;
  tools: PlannedTool[];
}

const OFF_ROUTE_HISTORIES: OffRouteHistory[] = OFF_ROUTES.flatMap((_, route) =>
  (["rich", "stable only", "bare"] as const).map((shape) => ({ route, shape }))
);

function resolveOffRoute(history: OffRouteHistory): OffRoutePlan {
  const rich = history.shape === "rich";
  const bare = history.shape === "bare";
  const fnTool = (i: number, deferred: boolean): PlannedTool => ({
    name: `t${i}`,
    kind: "function",
    deferred,
  });
  return {
    route: OFF_ROUTES[history.route],
    shape: history.shape,
    stableText: bare ? "" : STABLE_TEXT,
    volatileText: rich ? VOLATILE_TEXT : null,
    upstream: rich,
    extra: rich ? "1h" : bare ? "none" : "ephemeral",
    ttl: rich ? "1h" : bare ? null : "5m",
    tools: rich
      ? [fnTool(0, false), fnTool(1, true), fnTool(2, false)]
      : bare
        ? []
        : [fnTool(0, true)],
  };
}

/** A fetch that records the body it gets and answers 500, so the request stops at one call. */
function capturingFetch(bodies: Json[]): typeof fetch {
  const fetchImpl = async (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Json);
    return new Response(JSON.stringify({ error: { type: "api_error", message: "oracle" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  };
  return Object.assign(fetchImpl, fetch) as typeof fetch;
}

/**
 * The route's own SDK over `fetchImpl`. An Anthropic-wire route goes through the wrapper as
 * createModel wires it: `anthropic.disableBetaFeatures` turns injection off, and the wrapper
 * strips every marker instead (providerModelFactory.ts, "Anthropic-specific: merge global
 * disableBetaFeatures into muxProviderOptions").
 */
function wireModel(route: Route, ttl: Ttl | null, fetchImpl: typeof fetch): LanguageModel {
  const id = route.wireModelId;
  switch (route.wire) {
    case "anthropic":
      return createAnthropic({
        apiKey: "oracle",
        fetch: wrapFetchWithAnthropicCacheControl(
          fetchImpl,
          wireAnthropicCacheTtl(ttl ?? undefined, undefined),
          {
            injectCacheControl: route.providersConfig?.anthropic?.disableBetaFeatures !== true,
          }
        ),
      })(id);
    case "bedrock":
      return createAmazonBedrock({
        region: "us-east-1",
        accessKeyId: "oracle",
        secretAccessKey: "oracle",
        fetch: fetchImpl,
      })(id);
    case "google":
      return createGoogleGenerativeAI({ apiKey: "oracle", fetch: fetchImpl })(id);
    case "openai responses":
      return createOpenAI({ apiKey: "oracle", fetch: fetchImpl }).responses(id);
    case "openai chat":
      return createOpenAI({ apiKey: "oracle", fetch: fetchImpl }).chat(id);
    case "openai-compatible":
      return createOpenAICompatible({
        name: "compat",
        baseURL: "https://compat.example/v1",
        apiKey: "oracle",
        fetch: fetchImpl,
      }).chatModel(id);
    case "none":
      throw new Error(`the ${route.name} route has no wire this oracle judges`);
  }
}

interface OffRouteObservation {
  body: Json;
  /** The SDK's error when no request reached the wire. */
  error: string | null;
}

/**
 * Builds the request as assemblePromptPayload does on a route without a cached system row: the
 * OpenAI breakpoint row (with the unmarked volatile row after it) when the route takes one,
 * else the whole system prompt as one string. The history and tools still pass the helpers.
 * A helper that throws sends no request: the observation carries its error.
 */
async function driveOffRoute(
  plan: OffRoutePlan,
  observe: (checkpoint: string, value: unknown) => void
) {
  const bodies: Json[] = [];
  let error: string | null = null;
  try {
    await sendOffRoute(plan, capturingFetch(bodies));
  } catch (caught) {
    error = errorText(caught);
  }
  observe("request", {
    body: bodies[0] ?? null,
    error: bodies.length > 0 ? null : error,
  } satisfies OffRouteObservation);
}

async function sendOffRoute(plan: OffRoutePlan, fetchImpl: typeof fetch) {
  const { modelString, providersConfig, routeProvider } = plan.route;
  const user: ModelMessage = plan.upstream
    ? {
        role: "user",
        content: [
          {
            type: "text",
            text: "question 0",
            providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
          },
        ],
      }
    : userMessage(TEXT_USER, 0);
  const volatileRows: SystemModelMessage[] =
    plan.volatileText === null ? [] : [{ role: "system", content: plan.volatileText }];
  const cached = createCachedSystemMessage(plan.stableText, modelString, plan.ttl, providersConfig);
  const conversation = applyCacheControl([user], modelString, plan.ttl, providersConfig);
  const openaiCached = cached
    ? null
    : createOpenAICachedSystemMessage(
        plan.stableText,
        modelString,
        routeProvider,
        providersConfig,
        {
          openaiWireFormat: plan.route.openaiWireFormat,
        }
      );
  const systemText = plan.stableText + (plan.volatileText ?? "");
  const system: string | SystemModelMessage | SystemModelMessage[] | undefined = cached
    ? undefined
    : openaiCached
      ? volatileRows.length > 0
        ? [openaiCached, ...volatileRows]
        : openaiCached
      : systemText === ""
        ? undefined
        : systemText;
  const messages = cached ? [cached, ...volatileRows, ...conversation] : conversation;
  const tools = applyCacheControlToTools(
    buildTools(plan.tools),
    modelString,
    plan.ttl,
    providersConfig
  );
  await generateText({
    model: wireModel(plan.route, plan.ttl, fetchImpl),
    messages,
    ...(system === undefined ? {} : { system }),
    ...(plan.tools.length > 0 ? { tools } : {}),
    providerOptions: { anthropic: extraOptions(plan.extra) } as never,
    allowSystemInMessages: true,
    maxRetries: 0,
  });
}

/** Every key path in `value` whose key is one of `keys`, as `$.a[0].b`. */
const keyPaths = (value: Json, keys: ReadonlySet<string>): string[] =>
  keyValues(value, keys).map((entry) => entry.where);

const NO_MARKERS = "no markers where caching is off";
/** Every spelling a provider wire uses for a cache marker: Anthropic's, the SDKs', Bedrock's. */
const MARKER_KEYS: ReadonlySet<string> = new Set([
  "cache_control",
  "cacheControl",
  "cachePoint",
  "cache_point",
]);
const BREAKPOINT_KEYS: ReadonlySet<string> = new Set(["prompt_cache_breakpoint"]);
/** OpenAI's explicit breakpoint goes on a content block of the first input message. */
const FIRST_INPUT_BLOCK = /^\$\.(input|messages)\[0\]\.content\[\d+\]\.prompt_cache_breakpoint$/;

function checkNoMarkers(
  plan: OffRoutePlan,
  observations: readonly Observation[],
  breakpointAllowed: boolean
): Verdict {
  const request = observations.find((observation) => observation.checkpoint === "request")
    ?.value as OffRouteObservation | undefined;
  if (request?.body == null) {
    return violation(
      "request",
      `no request reached the wire: ${request?.error ?? "nothing observed"}`,
      NO_MARKERS
    );
  }
  const markers = keyPaths(request.body, MARKER_KEYS);
  if (markers.length > 0) {
    return violation(
      "request",
      `the ${plan.route.name} wire carries cache markers at ${markers.join(", ")}`,
      NO_MARKERS
    );
  }
  const breakpoints = keyPaths(request.body, BREAKPOINT_KEYS);
  if (!breakpointAllowed && breakpoints.length > 0) {
    return violation(
      "request",
      `the ${plan.route.name} wire carries an OpenAI breakpoint at ${breakpoints.join(", ")}`,
      NO_MARKERS
    );
  }
  if (breakpoints.length > 1) {
    return violation(
      "request",
      `the wire carries ${breakpoints.length} OpenAI breakpoints: ${breakpoints.join(", ")}`,
      NO_MARKERS
    );
  }
  const misplaced = breakpoints.find((path) => !FIRST_INPUT_BLOCK.test(path));
  return misplaced === undefined
    ? pass
    : violation(
        "request",
        `the OpenAI breakpoint sits at ${misplaced}, not on the first input message`,
        NO_MARKERS
      );
}

const offRouteLabel = (history: OffRouteHistory) =>
  `${OFF_ROUTES[history.route].name}: ${history.shape}`;

oracleProperty({
  id: "cache-strategy-no-markers-where-caching-is-off",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#openaiExplicitPromptCachingAvailable",
    "src/common/utils/ai/cacheStrategy.ts#createOpenAICachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#isOfficialProviderBaseUrl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
    "src/node/services/providerModelFactory.ts#wireAnthropicCacheTtl",
  ],
  law: {
    statement:
      "For every request on an ineligible route (a non-Anthropic model, disableBetaFeatures, a custom or Coder route whose wire is not Anthropic, Bedrock), no marker reaches the wire, even one added upstream. An OpenAI request carries at most one explicit breakpoint, only on the direct official GPT-6 route with API-key auth, on its first input message, never in instructions.",
    authority: `cacheStrategy.ts, supportsAnthropicCache: "ZDR: the backend-authoritative disableBetaFeatures flag turns prompt caching off for every Anthropic-wire route"; providerModelFactory.ts: "strict ZDR proxies reject cache_control when beta features are off". cacheStrategy.ts, openaiExplicitPromptCachingAvailable: explicit breakpoints "are only known to work on the official direct OpenAI API with API-key auth, so every branch fails closed until proven eligible". ${OPENAI_CACHING_DOC}: instructions cannot hold an explicit breakpoint. ${DECISION}: Bedrock gets no cache points; no cache point reaches the Bedrock wire. cacheStrategy.test.ts: each route's eligibility.`,
    limits:
      "One request per route, without tool steps: the helpers mark a request before its first step, and the wrapper's ZDR strip runs on every step alike. OpenRouter and the Coder routes with no known wire are not judged here: their wire is another service's. Whether an eligible OpenAI route must carry the breakpoint is the stable-block breakpoint law's.",
  },
  histories: {
    enumerated: OFF_ROUTE_HISTORIES,
    states: [
      "upstream marker",
      "cacheControl extra",
      "beta features off",
      "Bedrock",
      "OpenAI breakpoint route",
      "volatile tail",
    ],
  },
  label: offRouteLabel,
  resolve: resolveOffRoute,
  reached: (plan) => [
    ...(plan.upstream ? ["upstream marker"] : []),
    ...(plan.extra === "none" ? [] : ["cacheControl extra"]),
    ...(plan.route.providersConfig?.anthropic?.disableBetaFeatures === true
      ? ["beta features off"]
      : []),
    ...(plan.route.wire === "bedrock" ? ["Bedrock"] : []),
    ...(plan.route.openaiBreakpoint ? ["OpenAI breakpoint route"] : []),
    ...(plan.volatileText === null ? [] : ["volatile tail"]),
  ],
  // The route table's fact for the route, from cacheStrategy.test.ts's case for it.
  model: (plan) => plan.route.openaiBreakpoint,
  driver: driveOffRoute,
  check: checkNoMarkers,
  calibrations: [
    {
      name: "an upstream system marker under disableBetaFeatures",
      law: NO_MARKERS,
      difference: "carries cache markers",
      history: { enumerated: "direct Anthropic with beta features off (ZDR): rich" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "request") return observation;
          const request = structuredClone(observation.value as OffRouteObservation);
          const block = isJsonRecord(request.body) ? recordsOf(request.body.system)[0] : undefined;
          if (block) block.cache_control = { type: "ephemeral" };
          return { ...observation, value: request };
        }),
    },
    {
      name: "a second OpenAI breakpoint on the volatile row",
      law: NO_MARKERS,
      difference: "2 OpenAI breakpoints",
      history: { enumerated: "GPT-6.1 Sol: rich" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "request") return observation;
          const request = structuredClone(observation.value as OffRouteObservation);
          // The volatile row's string content takes the breakpoint on the row itself.
          const row = isJsonRecord(request.body) ? recordsOf(request.body.input)[1] : undefined;
          const block = recordsOf(row?.content)[0] ?? row;
          if (block) block.prompt_cache_breakpoint = { mode: "explicit" };
          return { ...observation, value: request };
        }),
    },
  ],
});

// --- The OpenAI breakpoint on the stable block -------------------------------------------------

const STABLE_BREAKPOINT = "the OpenAI breakpoint on the stable block";

/** The routes that take OpenAI's explicit breakpoint, in every shape. */
const OPENAI_BREAKPOINT_HISTORIES = OFF_ROUTE_HISTORIES.filter(
  (history) => OFF_ROUTES[history.route].openaiBreakpoint
);

/** The wire path of the stable block's breakpoint: the first input message's stable text block. */
function stableBreakpointPaths(body: JsonRecord, stableText: string): string[] {
  return (["input", "messages"] as const).flatMap((key) =>
    recordsOf(body[key]).flatMap((row, i) =>
      recordsOf(row.content).flatMap((block, j) =>
        block.text === stableText ? [`$.${key}[${i}].content[${j}].prompt_cache_breakpoint`] : []
      )
    )
  );
}

function checkStableBreakpoint(
  plan: OffRoutePlan,
  observations: readonly Observation[],
  expected: boolean
): Verdict {
  const request = observations.find((observation) => observation.checkpoint === "request")
    ?.value as OffRouteObservation | undefined;
  if (!isJsonRecord(request?.body ?? null)) {
    return violation(
      "request",
      `no request reached the wire: ${request?.error ?? "nothing observed"}`,
      STABLE_BREAKPOINT
    );
  }
  const body = request?.body as JsonRecord;
  const breakpoints = keyValues(body, BREAKPOINT_KEYS);
  const where = breakpoints.map((breakpoint) => breakpoint.where).join(", ");
  if (!expected) {
    return breakpoints.length === 0
      ? pass
      : violation(
          "request",
          `the wire carries an OpenAI breakpoint at ${where} with an empty stable block`,
          STABLE_BREAKPOINT
        );
  }
  if (breakpoints.length !== 1) {
    return violation(
      "request",
      breakpoints.length === 0
        ? "the wire carries no OpenAI breakpoint, where the stable block takes one"
        : `the wire carries ${breakpoints.length} OpenAI breakpoints (${where}), where only the stable block takes one`,
      STABLE_BREAKPOINT
    );
  }
  const [breakpoint] = breakpoints;
  if (!stableBreakpointPaths(body, plan.stableText).includes(breakpoint.where)) {
    return violation(
      "request",
      `the OpenAI breakpoint sits at ${breakpoint.where}, not on the stable block`,
      STABLE_BREAKPOINT
    );
  }
  return sameJson(breakpoint.value, { mode: "explicit" })
    ? pass
    : violation(
        "request",
        `the stable block's breakpoint is ${JSON.stringify(breakpoint.value)}, not an explicit one`,
        STABLE_BREAKPOINT
      );
}

/** The eligible route with one conjunct of its eligibility flipped: production configured wrongly. */
const flippedRoute =
  (change: (plan: OffRoutePlan) => OffRoutePlan) =>
  (plan: OffRoutePlan, observe: (checkpoint: string, value: unknown) => void) =>
    driveOffRoute(change(plan), observe);

oracleProperty({
  id: "cache-strategy-openai-breakpoint-on-the-stable-block",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#openaiExplicitPromptCachingAvailable",
    "src/common/utils/ai/cacheStrategy.ts#createOpenAICachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#isOfficialProviderBaseUrl",
  ],
  law: {
    statement:
      "For every request on the direct official GPT-6 route with API-key auth and a non-empty stable system block, the stable block carries OpenAI's one explicit breakpoint, and the volatile tail does not.",
    authority: `cacheStrategy.ts, createOpenAICachedSystemMessage: "one explicit OpenAI prompt cache breakpoint at the end of Xum's stable system/developer instructions", and openaiExplicitPromptCachingAvailable: explicit breakpoints are "only known to work on the official direct OpenAI API with API-key auth". ${OPENAI_CACHING_DOC}: an explicit breakpoint goes on a content block of an input message. cacheStrategy.test.ts: each route's eligibility. ${DELEGATED_DECISION}: on the direct official GPT-6 route with API-key auth, the stable block carries the breakpoint and the volatile tail does not.`,
    limits:
      "A route that fails any part of the eligibility conjunction carries no breakpoint: the no-markers law judges it. An empty stable block has no breakpoint. One request per route, without tool steps: the breakpoint row is built before the first step.",
  },
  histories: {
    enumerated: OPENAI_BREAKPOINT_HISTORIES,
    states: [
      "volatile tail",
      "Chat Completions wire",
      "empty stable block",
      "official base URL set",
    ],
  },
  label: offRouteLabel,
  resolve: resolveOffRoute,
  reached: (plan) => {
    const openaiEntry = plan.route.providersConfig?.openai;
    return [
      ...(plan.volatileText === null ? [] : ["volatile tail"]),
      ...(plan.route.wire === "openai chat" ? ["Chat Completions wire"] : []),
      ...(plan.stableText === "" ? ["empty stable block"] : []),
      ...((openaiEntry?.baseUrl ?? openaiEntry?.baseUrlResolved) != null
        ? ["official base URL set"]
        : []),
    ];
  },
  // The route table's fact for the route (cacheStrategy.test.ts), and a non-empty stable block.
  model: (plan) => plan.route.openaiBreakpoint && plan.stableText !== "",
  driver: driveOffRoute,
  check: checkStableBreakpoint,
  calibrations: [
    {
      name: "a custom base URL",
      law: STABLE_BREAKPOINT,
      difference: "carries no OpenAI breakpoint",
      history: { enumerated: "GPT-6.1 Sol: rich" },
      driver: flippedRoute((plan) => ({
        ...plan,
        route: {
          ...plan.route,
          providersConfig: openaiConfig({ baseUrl: "https://proxy.example.com/v1" }),
        },
      })),
    },
    {
      name: "Codex OAuth without an API key",
      law: STABLE_BREAKPOINT,
      difference: "carries no OpenAI breakpoint",
      history: { enumerated: "GPT-6.1 Sol: rich" },
      driver: flippedRoute((plan) => ({
        ...plan,
        route: {
          ...plan.route,
          providersConfig: openaiConfig({
            apiKeySet: false,
            apiKeySource: undefined,
            codexOauthSet: true,
          }),
        },
      })),
    },
    {
      name: "a model before GPT-6",
      law: STABLE_BREAKPOINT,
      difference: "carries no OpenAI breakpoint",
      history: { enumerated: "GPT-6.1 Sol: rich" },
      driver: flippedRoute((plan) => ({
        ...plan,
        route: { ...plan.route, modelString: "openai:gpt-5.2", wireModelId: "gpt-5.2" },
      })),
    },
    {
      name: "an empty stable block",
      law: STABLE_BREAKPOINT,
      difference: "carries no OpenAI breakpoint",
      history: { enumerated: "GPT-6.1 Sol: stable only" },
      driver: flippedRoute((plan) => ({ ...plan, stableText: "" })),
    },
    {
      name: "the breakpoint on the volatile row",
      law: STABLE_BREAKPOINT,
      difference: "not on the stable block",
      history: { enumerated: "GPT-6.1 Sol: rich" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "request") return observation;
          const request = structuredClone(observation.value as OffRouteObservation);
          const rows = isJsonRecord(request.body) ? recordsOf(request.body.input) : [];
          const stable = recordsOf(rows[0]?.content)[0];
          if (stable && rows[1]) {
            delete stable.prompt_cache_breakpoint;
            rows[1].prompt_cache_breakpoint = { mode: "explicit" };
          }
          return { ...observation, value: request };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// The helpers and the wrapper as functions: random message arrays, tool sets and request bodies
// on every route. Marking is a frame: the marked part's or tool's marker changes, nothing else.
// ---------------------------------------------------------------------------------------------

type MarkerSpec = null | "ephemeral" | Ttl;
interface OptionsSpec {
  /** Anthropic keys beside a marker: a reasoning part's signature, and a stale marker. */
  signature: boolean;
  marker: MarkerSpec;
  /** Another provider's key (OpenAI's item id), which marking must keep. */
  openai: boolean;
}
type PartKind = "text" | "reasoning" | "tool-call" | "tool-result" | "file";
type Role = "system" | "user" | "assistant" | "tool";
interface PartSpec {
  kind: PartKind;
  options: OptionsSpec | null;
}
interface MessageSpec {
  role: Role;
  content: "string" | PartSpec[];
  options: OptionsSpec | null;
}
interface HelperToolSpec {
  deferred: boolean;
  options: OptionsSpec | null;
  /** A provider-native tool (web_search), which tool() cannot recreate. */
  provider: boolean;
  /** An own symbol property, as the task tool's parallelism marker is. */
  symbol: boolean;
}
type BodyKind =
  | "messages"
  | "invalid json"
  | "not a POST"
  /** An init without a method: fetch sends a GET. */
  | "no method"
  | "not a string"
  | "no init"
  | "null"
  | "array"
  | "number";
type WireBlockType = "text" | "thinking" | "tool_use" | "tool_result" | "image";
interface BodySpec {
  kind: BodyKind;
  inject: boolean;
  ttl: Ttl | null;
  tools: { deferred: boolean; marker: MarkerSpec }[];
  system: "none" | "string" | MarkerSpec[];
  messages: {
    role: "user" | "assistant";
    content: "string" | { type: WireBlockType; marker: MarkerSpec }[];
  }[];
  /** The extra's top-level marker, as the SDK serializes it. */
  topLevel: MarkerSpec;
}
interface HelperHistory {
  route: number;
  ttl: Ttl | null;
  stable: boolean;
  messages: MessageSpec[];
  tools: HelperToolSpec[];
  body: BodySpec;
}

const markerSpecArb = fc.constantFrom<MarkerSpec>(null, null, "ephemeral", "5m", "1h");
const optionsArb: fc.Arbitrary<OptionsSpec | null> = fc.option(
  fc.record({ signature: fc.boolean(), marker: markerSpecArb, openai: fc.boolean() }),
  { nil: null }
);
const partArb: fc.Arbitrary<PartSpec> = fc.record({
  kind: fc.constantFrom<PartKind>("text", "reasoning", "tool-call", "tool-result", "file"),
  options: optionsArb,
});
const messageArb: fc.Arbitrary<MessageSpec> = fc.record({
  role: fc.constantFrom<Role>("system", "user", "assistant", "assistant", "tool"),
  content: fc.oneof(fc.constant("string" as const), fc.array(partArb, { maxLength: 4 })),
  options: optionsArb,
});
const helperToolArb: fc.Arbitrary<HelperToolSpec> = fc.record({
  deferred: fc.constantFrom(false, false, true),
  options: optionsArb,
  provider: fc.constantFrom(false, false, false, true),
  symbol: fc.boolean(),
});
const bodyArb: fc.Arbitrary<BodySpec> = fc.record({
  kind: fc.constantFrom<BodyKind>(
    "messages",
    "messages",
    "messages",
    "messages",
    "invalid json",
    "not a POST",
    "no method",
    "not a string",
    "no init",
    "null",
    "array",
    "number"
  ),
  inject: fc.constantFrom(true, true, false),
  ttl: ttlArb,
  tools: fc.array(
    fc.record({ deferred: fc.constantFrom(false, false, true), marker: markerSpecArb }),
    {
      maxLength: 3,
    }
  ),
  system: fc.oneof(
    fc.constant("none" as const),
    fc.constant("string" as const),
    fc.array(markerSpecArb, { maxLength: 3 })
  ),
  messages: fc.array(
    fc.record({
      role: fc.constantFrom<"user" | "assistant">("user", "assistant"),
      content: fc.oneof(
        fc.constant("string" as const),
        fc.array(
          fc.record({
            type: fc.constantFrom<WireBlockType>(
              "text",
              "thinking",
              "tool_use",
              "tool_result",
              "image"
            ),
            marker: markerSpecArb,
          }),
          { maxLength: 3 }
        )
      ),
    }),
    { maxLength: 3 }
  ),
  topLevel: markerSpecArb,
});
const helperArb: fc.Arbitrary<HelperHistory> = fc.record({
  route: fc.nat({ max: ROUTES.length - 1 }),
  ttl: ttlArb,
  stable: fc.constantFrom(true, true, false),
  messages: fc.array(messageArb, { maxLength: 4 }),
  tools: fc.array(helperToolArb, { maxLength: 4 }),
  body: bodyArb,
});

interface HelperPlan {
  route: Route;
  ttl: Ttl | null;
  stableText: string;
  /** The message array as data: the helpers' input, which the model reads too. */
  messages: JsonRecord[];
  tools: (HelperToolSpec & { name: string })[];
  body: { kind: BodyKind; inject: boolean; ttl: Ttl | null; text: string };
}

const markerJson = (marker: MarkerSpec): JsonRecord | null =>
  marker === null
    ? null
    : marker === "ephemeral"
      ? { type: "ephemeral" }
      : { type: "ephemeral", ttl: marker };

function optionsJson(spec: OptionsSpec | null, extra: JsonRecord = {}): JsonRecord | undefined {
  if (spec === null) return Object.keys(extra).length > 0 ? { anthropic: extra } : undefined;
  const marker = markerJson(spec.marker);
  const anthropic: JsonRecord = {
    ...extra,
    ...(spec.signature ? { signature: "sig-oracle" } : {}),
    ...(marker === null ? {} : { cacheControl: marker }),
  };
  return {
    ...(Object.keys(anthropic).length > 0 ? { anthropic } : {}),
    ...(spec.openai ? { openai: { itemId: "item_oracle" } } : {}),
    xum: { origin: "oracle" },
  };
}

/** The part a role can hold: a user row has text and files, a tool row only tool results. */
function partJson(role: Role, spec: PartSpec, i: number): JsonRecord {
  const allowed: Record<Role, readonly PartKind[]> = {
    system: [],
    user: ["text", "file"],
    assistant: ["text", "reasoning", "tool-call", "file"],
    tool: ["tool-result"],
  };
  const kind = allowed[role].includes(spec.kind) ? spec.kind : allowed[role][0];
  const options = optionsJson(spec.options);
  const withOptions = (part: JsonRecord): JsonRecord =>
    options ? { ...part, providerOptions: options } : part;
  switch (kind) {
    case "text":
      return withOptions({ type: "text", text: `text ${i}` });
    case "reasoning":
      return withOptions({ type: "reasoning", text: `thought ${i}` });
    case "tool-call":
      return withOptions({ type: "tool-call", toolCallId: `call_${i}`, toolName: "t0", input: {} });
    case "tool-result":
      return withOptions({
        type: "tool-result",
        toolCallId: `call_${i}`,
        toolName: "t0",
        output: { type: "text", value: "ok" },
      });
    case "file":
      return withOptions({ type: "file", mediaType: "image/png", data: PNG });
  }
}

function messageJson(spec: MessageSpec, i: number): JsonRecord {
  const options = optionsJson(spec.options);
  // A system row's content is a string; a tool row's is an array.
  const content =
    spec.role === "system" || (spec.content === "string" && spec.role !== "tool")
      ? `${spec.role} message ${i}`
      : spec.content === "string"
        ? []
        : spec.content.map((part, j) => partJson(spec.role, part, j));
  return { role: spec.role, content, ...(options ? { providerOptions: options } : {}) };
}

function wireBlockJson(type: WireBlockType, i: number): JsonRecord {
  switch (type) {
    case "text":
      return { type: "text", text: `text ${i}` };
    case "thinking":
      return { type: "thinking", thinking: `thought ${i}`, signature: `sig-${i}` };
    case "tool_use":
      return { type: "tool_use", id: `toolu_${i}`, name: "t0", input: {} };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: `toolu_${i}`,
        content: [{ type: "text", text: "ok" }],
      };
    case "image":
      return { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } };
  }
}

const withWireMarker = (block: JsonRecord, marker: MarkerSpec): JsonRecord => {
  const json = markerJson(marker);
  return json === null ? block : { ...block, cache_control: json };
};

/** A Messages API body as @ai-sdk/anthropic serializes it, or one the wrapper cannot parse. */
function bodyText(spec: BodySpec): string {
  switch (spec.kind) {
    case "invalid json":
      return '{"messages": [';
    case "null":
      return "null";
    case "array":
      return "[]";
    case "number":
      return "5";
    default: {
      const topLevel = markerJson(spec.topLevel);
      const body: JsonRecord = {
        model: "claude-opus-5-5",
        max_tokens: 1024,
        ...(spec.tools.length > 0
          ? {
              tools: spec.tools.map((entry, i) =>
                withWireMarker(
                  {
                    name: `t${i}`,
                    description: `the t${i} tool`,
                    input_schema: { type: "object", properties: {} },
                    ...(entry.deferred ? { defer_loading: true } : {}),
                  },
                  entry.marker
                )
              ),
            }
          : {}),
        ...(spec.system === "none"
          ? {}
          : spec.system === "string"
            ? { system: STABLE_TEXT }
            : {
                system: spec.system.map((marker, i) =>
                  withWireMarker({ type: "text", text: `system ${i}` }, marker)
                ),
              }),
        messages: spec.messages.map((message, i) => ({
          role: message.role,
          content:
            message.content === "string"
              ? `${message.role} message ${i}`
              : message.content.map((block, j) =>
                  withWireMarker(wireBlockJson(block.type, j), block.marker)
                ),
        })),
        ...(topLevel === null ? {} : { cache_control: topLevel }),
      };
      return JSON.stringify(body);
    }
  }
}

function resolveHelpers(history: HelperHistory): HelperPlan {
  let provider = false;
  return {
    route: ROUTES[history.route],
    ttl: history.ttl,
    stableText: history.stable ? STABLE_TEXT : "",
    messages: history.messages.map(messageJson),
    // One provider tool at most, and never deferred: a provider tool takes no deferLoading.
    tools: history.tools.map((spec, i) => {
      const isProvider = spec.provider && !provider;
      provider ||= isProvider;
      return isProvider
        ? { ...spec, provider: true, deferred: false, name: "web_search" }
        : { ...spec, provider: false, name: `t${i}` };
    }),
    body: {
      kind: history.body.kind,
      inject: history.body.inject,
      ttl: history.body.ttl,
      text: bodyText(history.body),
    },
  };
}

const ORACLE_SYMBOL = Symbol("oracle tool marker");

function helperTools(plan: HelperPlan): Record<string, Tool> {
  return Object.fromEntries(
    plan.tools.map((spec): [string, Tool] => {
      const options = optionsJson(spec.options, spec.deferred ? { deferLoading: true } : {});
      const built = spec.provider
        ? (anthropic.tools.webSearch_20250305({ maxUses: 2 }) as Tool)
        : tool({
            description: `the ${spec.name} tool`,
            inputSchema: jsonSchema({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
            execute: async () => `ran ${spec.name}`,
          });
      if (options) built.providerOptions = options as Tool["providerOptions"];
      if (spec.symbol)
        Object.defineProperty(built, ORACLE_SYMBOL, { value: true, enumerable: false });
      return [spec.name, built];
    })
  );
}

/** A tool as data: its own keys (symbols by description), each value's type, its providerOptions. */
function describeTool(entry: Tool | undefined): Json {
  if (entry === undefined) return null;
  const keys = Reflect.ownKeys(entry);
  const name = (key: string | symbol) =>
    typeof key === "symbol" ? `symbol ${key.description ?? ""}` : key;
  return {
    keys: keys.map(name).sort(),
    types: Object.fromEntries(
      keys.map((key) => [name(key), typeof (entry as Record<string | symbol, unknown>)[key]])
    ),
    providerOptions: toJson(entry.providerOptions),
  };
}

interface ToolsObservation {
  names: string[];
  /** Per tool: whether the helper returned the very object it got. */
  same: Record<string, boolean>;
  tools: Record<string, Json>;
}
const observeTools = (
  input: Record<string, Tool>,
  output: Record<string, Tool>
): ToolsObservation => ({
  names: Object.keys(output),
  same: Object.fromEntries(Object.keys(output).map((name) => [name, output[name] === input[name]])),
  tools: Object.fromEntries(Object.keys(output).map((name) => [name, describeTool(output[name])])),
});

interface WrapperObservation {
  /** The body the base fetch got: its text, or its type when it is not a string. */
  forwarded: string | null;
  /** Whether the base fetch got the very init object the wrapper got. */
  sameInit: boolean;
}

/** Calls `call`, recording its result, or the error it throws, at `checkpoint`. */
async function observeCall(
  observe: (checkpoint: string, value: unknown) => void,
  checkpoint: string,
  call: () => unknown
) {
  try {
    observe(checkpoint, await call());
  } catch (error) {
    observe(`${checkpoint} error`, errorText(error));
  }
}

async function sendThroughWrapper(plan: HelperPlan, text: string): Promise<WrapperObservation> {
  const forwarded: { init: RequestInit | undefined }[] = [];
  const base = Object.assign(async (_input: unknown, init?: RequestInit) => {
    forwarded.push({ init });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }, fetch) as typeof fetch;
  const wrapped = wrapFetchWithAnthropicCacheControl(base, plan.body.ttl, {
    injectCacheControl: plan.body.inject,
  });
  const init: RequestInit | undefined =
    plan.body.kind === "no init"
      ? undefined
      : {
          ...(plan.body.kind === "no method"
            ? {}
            : { method: plan.body.kind === "not a POST" ? "GET" : "POST" }),
          headers: { "content-type": "application/json" },
          body: plan.body.kind === "not a string" ? new TextEncoder().encode(text) : text,
        };
  await wrapped("https://api.anthropic.com/v1/messages", init);
  const got = forwarded[0]?.init;
  return {
    forwarded:
      typeof got?.body === "string" ? got.body : got?.body == null ? null : `[${typeof got.body}]`,
    sameInit: got === init,
  };
}

/** A system-row helper's result as data: `null` (no row, as typed) is not `undefined`. */
const rowJson = (row: unknown): Json => (row === undefined ? "undefined" : toJson(row));

/**
 * Runs every helper twice on the plan's inputs and once on its own output, and the wrapper on
 * the plan's body and on its own output, recording each result and each input after the call.
 */
async function driveHelpers(
  plan: HelperPlan,
  observe: (checkpoint: string, value: unknown) => void
) {
  const { modelString, providersConfig, routeProvider } = plan.route;
  const input = structuredClone(plan.messages) as unknown as ModelMessage[];
  await observeCall(observe, "applyCacheControl", () => {
    const output = applyCacheControl(input, modelString, plan.ttl, providersConfig);
    return {
      output: toJson(output),
      again: toJson(applyCacheControl(output, modelString, plan.ttl, providersConfig)),
      repeat: toJson(applyCacheControl(input, modelString, plan.ttl, providersConfig)),
      input: toJson(input),
    };
  });
  await observeCall(observe, "createCachedSystemMessage", () => ({
    output: rowJson(
      createCachedSystemMessage(plan.stableText, modelString, plan.ttl, providersConfig)
    ),
    repeat: rowJson(
      createCachedSystemMessage(plan.stableText, modelString, plan.ttl, providersConfig)
    ),
  }));
  await observeCall(observe, "createOpenAICachedSystemMessage", () => {
    const call = () =>
      rowJson(
        createOpenAICachedSystemMessage(
          plan.stableText,
          modelString,
          routeProvider,
          providersConfig,
          {
            openaiWireFormat: plan.route.openaiWireFormat,
          }
        )
      );
    return { output: call(), repeat: call() };
  });
  const tools = helperTools(plan);
  const toolsBefore = observeTools(tools, tools);
  await observeCall(observe, "applyCacheControlToTools", () => {
    const output = applyCacheControlToTools(tools, modelString, plan.ttl, providersConfig);
    return {
      before: toolsBefore,
      output: observeTools(tools, output),
      again: observeTools(
        output,
        applyCacheControlToTools(output, modelString, plan.ttl, providersConfig)
      ),
      repeat: observeTools(
        tools,
        applyCacheControlToTools(tools, modelString, plan.ttl, providersConfig)
      ),
      after: observeTools(tools, tools),
    };
  });
  await observeCall(observe, "wrapper", async () => {
    const output = await sendThroughWrapper(plan, plan.body.text);
    return {
      output,
      repeat: await sendThroughWrapper(plan, plan.body.text),
      again:
        output.forwarded === null || plan.body.kind !== "messages"
          ? null
          : await sendThroughWrapper(plan, output.forwarded),
    };
  });
}

// --- The model of the helpers -------------------------------------------------------------------

/** The turn's marker: `{ type: "ephemeral" }` takes Anthropic's default TTL. */
const turnMarker = (ttl: Ttl | null): JsonRecord => markerJson(ttl ?? "ephemeral") ?? {};

/** `options` with the Anthropic marker set, every other key of every namespace kept. */
function withMarker(options: Json | undefined, marker: JsonRecord): JsonRecord {
  const record = isJsonRecord(options) ? options : {};
  const anthropicOptions = isJsonRecord(record.anthropic) ? record.anthropic : {};
  return { ...record, anthropic: { ...anthropicOptions, cacheControl: marker } };
}

/**
 * applyCacheControl's output: "Adds a cache marker to the last message so the entire
 * conversation is cached", on the last content part (a string row takes it on the row), on a
 * route that keeps Anthropic's cache; elsewhere, and with nothing to mark, the input itself.
 */
function expectMarkedMessages(plan: HelperPlan): JsonRecord[] {
  const last = plan.messages.at(-1);
  if (!plan.route.anthropicCache || last === undefined) return plan.messages;
  const marker = turnMarker(plan.ttl);
  const content = last.content;
  const marked: JsonRecord =
    typeof content === "string"
      ? { ...last, providerOptions: withMarker(last.providerOptions, marker) }
      : Array.isArray(content) && content.length > 0
        ? {
            ...last,
            content: content.map((part, i) =>
              i === content.length - 1 && isJsonRecord(part)
                ? { ...part, providerOptions: withMarker(part.providerOptions, marker) }
                : part
            ),
          }
        : last;
  return [...plan.messages.slice(0, -1), marked];
}

interface HelperExpectation {
  messages: JsonRecord[];
  system: JsonRecord | null;
  /** The OpenAI rows the helper may return: none, or the stable text with one breakpoint. */
  openaiSystems: (JsonRecord | null)[];
  /** The one tool whose marker changes, with the providerOptions it must end with. */
  markedTool: { name: string; providerOptions: JsonRecord } | null;
}

function expectHelpers(plan: HelperPlan): HelperExpectation {
  const eligible = plan.route.anthropicCache;
  const marked = eligible ? plan.tools.findLast((entry) => !entry.deferred) : undefined;
  return {
    messages: expectMarkedMessages(plan),
    system:
      eligible && plan.stableText !== ""
        ? {
            role: "system",
            content: plan.stableText,
            providerOptions: { anthropic: { cacheControl: turnMarker(plan.ttl) } },
          }
        : null,
    openaiSystems:
      plan.route.openaiBreakpoint && plan.stableText !== ""
        ? [
            null,
            {
              role: "system",
              content: plan.stableText,
              providerOptions: { openai: { promptCacheBreakpoint: { mode: "explicit" } } },
            },
          ]
        : [null],
    markedTool:
      marked === undefined
        ? null
        : {
            name: marked.name,
            providerOptions: withMarker(
              optionsJson(marked.options, marked.deferred ? { deferLoading: true } : {}),
              turnMarker(plan.ttl)
            ),
          },
  };
}

// --- The check of the frame law -------------------------------------------------------------------

const FRAME = "marking keeps everything else";

/** JSON with every object's keys sorted: key order is no part of the contract. */
function canonical(value: Json): string {
  const sort = (inner: Json): Json =>
    Array.isArray(inner)
      ? inner.map(sort)
      : isJsonRecord(inner)
        ? Object.fromEntries(
            Object.keys(inner)
              .sort()
              .map((key) => [key, sort(inner[key])])
          )
        : inner;
  return JSON.stringify(sort(value));
}
const sameJson = (a: Json | undefined, b: Json | undefined) =>
  canonical(a ?? null) === canonical(b ?? null);

type Valued<T> = (checkpoint: string) => T;

function checkMessages(
  value: Valued<{ output: Json; again: Json; repeat: Json; input: Json }>,
  plan: HelperPlan,
  expected: HelperExpectation
) {
  const call = value("applyCacheControl");
  if (!sameJson(call.output, expected.messages)) {
    return violation(
      "applyCacheControl",
      `the output ${canonical(call.output)} differs from ${canonical(expected.messages)}`,
      FRAME
    );
  }
  if (!sameJson(call.again, call.output)) {
    return violation(
      "applyCacheControl",
      `a second call changes the output to ${canonical(call.again)}`,
      FRAME
    );
  }
  if (!sameJson(call.repeat, call.output)) {
    return violation(
      "applyCacheControl",
      `a repeated call returns ${canonical(call.repeat)}`,
      FRAME
    );
  }
  if (!sameJson(call.input, plan.messages)) {
    return violation(
      "applyCacheControl",
      `the call mutated its input to ${canonical(call.input)}`,
      FRAME
    );
  }
  return undefined;
}

function checkSystems(
  value: Valued<{ output: Json; repeat: Json }>,
  expected: HelperExpectation
): Verdict | undefined {
  const anthropicRow = value("createCachedSystemMessage");
  if (
    !sameJson(anthropicRow.output, expected.system) ||
    !sameJson(anthropicRow.repeat, anthropicRow.output)
  ) {
    return violation(
      "createCachedSystemMessage",
      `the row ${canonical(anthropicRow.output)} (then ${canonical(anthropicRow.repeat)}) differs from ${canonical(expected.system)}`,
      FRAME
    );
  }
  const openaiRow = value("createOpenAICachedSystemMessage");
  if (
    !expected.openaiSystems.some((allowed) => sameJson(openaiRow.output, allowed)) ||
    !sameJson(openaiRow.repeat, openaiRow.output)
  ) {
    return violation(
      "createOpenAICachedSystemMessage",
      `the row ${canonical(openaiRow.output)} (then ${canonical(openaiRow.repeat)}) is none of ${canonical(expected.openaiSystems)}`,
      FRAME
    );
  }
  return undefined;
}

interface ToolsCall {
  before: ToolsObservation;
  output: ToolsObservation;
  again: ToolsObservation;
  repeat: ToolsObservation;
  after: ToolsObservation;
}

function checkTools(value: Valued<ToolsCall>, expected: HelperExpectation): Verdict | undefined {
  const call = value("applyCacheControlToTools");
  const { before, output } = call;
  if (JSON.stringify(output.names) !== JSON.stringify(before.names)) {
    return violation(
      "applyCacheControlToTools",
      `the tools [${output.names.join(", ")}] differ from [${before.names.join(", ")}]`,
      FRAME
    );
  }
  for (const name of before.names) {
    const want = expected.markedTool?.name === name ? expected.markedTool : null;
    if (want === null) {
      if (!output.same[name]) {
        return violation(
          "applyCacheControlToTools",
          `the unmarked tool ${name} was replaced`,
          FRAME
        );
      }
      continue;
    }
    const got = output.tools[name] as { keys: string[]; types: JsonRecord; providerOptions: Json };
    const had = before.tools[name] as { keys: string[]; types: JsonRecord };
    const keys = [...new Set([...had.keys, "providerOptions"])].sort();
    const types = { ...had.types, providerOptions: "object" };
    if (!sameJson(got.providerOptions, want.providerOptions)) {
      return violation(
        "applyCacheControlToTools",
        `the marked tool ${name} has providerOptions ${canonical(got.providerOptions)}, not ${canonical(want.providerOptions)}`,
        FRAME
      );
    }
    if (!sameJson(got.keys, keys) || !sameJson(got.types, types)) {
      return violation(
        "applyCacheControlToTools",
        `the marked tool ${name} has keys ${canonical(got.types)}, where it had ${canonical(had.types)}`,
        FRAME
      );
    }
  }
  for (const [label, other] of [
    ["a second call", call.again],
    ["a repeated call", call.repeat],
  ] as const) {
    if (
      !sameJson(toJson(other.tools), toJson(output.tools)) ||
      !sameJson(other.names, output.names)
    ) {
      return violation(
        "applyCacheControlToTools",
        `${label} returns ${canonical(toJson(other.tools))}`,
        FRAME
      );
    }
  }
  if (!sameJson(toJson(call.after), toJson(before))) {
    return violation(
      "applyCacheControlToTools",
      `the call mutated its input to ${canonical(toJson(call.after.tools))}`,
      FRAME
    );
  }
  return undefined;
}

/** The requests the wrapper must forward as they came: no POST with a JSON text body. */
const CANNOT_MARK: readonly BodyKind[] = [
  "invalid json",
  "not a POST",
  "no method",
  "not a string",
  "no init",
];

/** A forwarded body's text as JSON with its markers removed, or the text when it is not JSON. */
function unmarked(text: string): string {
  try {
    return canonical(withoutMarkers(JSON.parse(text) as Json));
  } catch {
    return text;
  }
}

function checkWrapper(
  value: Valued<{
    output: WrapperObservation;
    repeat: WrapperObservation;
    again: WrapperObservation | null;
  }>,
  plan: HelperPlan
): Verdict | undefined {
  const { output, repeat, again } = value("wrapper");
  const { kind, text } = plan.body;
  if (CANNOT_MARK.includes(kind)) {
    return output.sameInit
      ? undefined
      : violation(
          "wrapper",
          `a request whose body it cannot mark (${kind}) was not forwarded as it came`,
          FRAME
        );
  }
  if (output.forwarded === null) {
    return violation("wrapper", "the base fetch got no body", FRAME);
  }
  if (unmarked(output.forwarded) !== unmarked(text)) {
    return violation(
      "wrapper",
      `the body ${unmarked(output.forwarded)} differs from ${unmarked(text)} apart from markers`,
      FRAME
    );
  }
  if (repeat.forwarded !== output.forwarded) {
    return violation(
      "wrapper",
      `a repeated request forwards ${repeat.forwarded ?? "nothing"}`,
      FRAME
    );
  }
  if (
    again !== null &&
    !sameJson(JSON.parse(again.forwarded ?? "null") as Json, JSON.parse(output.forwarded) as Json)
  ) {
    return violation(
      "wrapper",
      `a second pass changes the body to ${again.forwarded ?? "nothing"}`,
      FRAME
    );
  }
  return undefined;
}

function checkHelpers(
  plan: HelperPlan,
  observations: readonly Observation[],
  expected: HelperExpectation
): Verdict {
  const error = observations.find((observation) => observation.checkpoint.endsWith(" error"));
  if (error !== undefined) {
    return violation(error.checkpoint, `the call threw ${String(error.value)}`, FRAME);
  }
  const value = <T>(checkpoint: string): T =>
    observations.find((observation) => observation.checkpoint === checkpoint)?.value as T;
  return (
    checkMessages(value, plan, expected) ??
    checkSystems(value, expected) ??
    checkTools(value, expected) ??
    checkWrapper(value, plan) ??
    pass
  );
}

// --- Constructed histories of the frame law -------------------------------------------------------

function routeIndex(name: string): number {
  const index = ROUTES.findIndex((route) => route.name === name);
  if (index < 0) throw new Error(`no route named ${name}`);
  return index;
}
const DIRECT = routeIndex("direct Anthropic");
const NO_OPTIONS: OptionsSpec = { signature: false, marker: null, openai: false };
const SIGNED: OptionsSpec = { signature: true, marker: null, openai: true };
const MESSAGES_BODY: BodySpec = {
  kind: "messages",
  inject: true,
  ttl: null,
  tools: [{ deferred: false, marker: null }],
  system: [null],
  messages: [{ role: "user", content: [{ type: "text", marker: null }] }],
  topLevel: null,
};
const userRow: MessageSpec = {
  role: "user",
  content: [{ kind: "text", options: null }],
  options: null,
};

const helperReach = (plan: HelperPlan): string[] => {
  const last = plan.messages.at(-1);
  const lastPart = Array.isArray(last?.content) ? recordsOf(last.content).at(-1) : undefined;
  const marked = plan.route.anthropicCache
    ? plan.tools.findLast((entry) => !entry.deferred)
    : undefined;
  const lastOptions = isJsonRecord(lastPart?.providerOptions)
    ? lastPart.providerOptions
    : undefined;
  return [
    ...(plan.route.anthropicCache ? [] : ["off route"]),
    ...(plan.route.openaiBreakpoint && plan.stableText !== "" ? ["OpenAI breakpoint route"] : []),
    ...(lastPart?.type === "reasoning" &&
    isJsonRecord(lastOptions?.anthropic) &&
    lastOptions.anthropic.signature !== undefined
      ? ["signed reasoning last"]
      : []),
    ...(typeof last?.content === "string" && last.providerOptions !== undefined
      ? ["string row with options"]
      : []),
    ...(Array.isArray(last?.content) && last.content.length === 0 ? ["empty last message"] : []),
    ...(marked?.provider === true ? ["provider tool marked"] : []),
    ...(marked?.symbol === true ? ["symbol tool marked"] : []),
    ...(plan.route.anthropicCache && plan.tools.at(-1)?.deferred === true && marked !== undefined
      ? ["deferred tool last"]
      : []),
    ...(CANNOT_MARK.includes(plan.body.kind) ? ["body it cannot mark"] : []),
    ...(["null", "array", "number"].includes(plan.body.kind) ? ["body not an object"] : []),
    ...(plan.body.kind === "messages" && !plan.body.inject ? ["stripped body"] : []),
    ...(plan.body.kind === "messages" &&
    plan.body.text.includes('"cache_control":{"type":"ephemeral","ttl":"1h"}}')
      ? ["top-level marker"]
      : []),
  ];
};

oracleProperty({
  id: "cache-strategy-marking-keeps-everything-else",
  owns: [
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControl",
    "src/common/utils/ai/cacheStrategy.ts#createCachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#applyCacheControlToTools",
    "src/common/utils/ai/cacheStrategy.ts#supportsAnthropicCache",
    "src/common/utils/ai/cacheStrategy.ts#openaiExplicitPromptCachingAvailable",
    "src/common/utils/ai/cacheStrategy.ts#createOpenAICachedSystemMessage",
    "src/common/utils/ai/cacheStrategy.ts#isOfficialProviderBaseUrl",
    "src/node/services/providerModelFactory.ts#markAnthropicCacheBody",
  ],
  law: {
    statement:
      "For every message array, tool set and request body: the helpers change only the marked part's or tool's marker, and every other providerOptions key survives; they are idempotent with the same arguments and deterministic; they never mutate their input and never throw; off an eligible route they return their input unchanged; the wrapper forwards a body it cannot parse unchanged.",
    authority: `cacheStrategy.ts, addCacheControlToLastContentPart: "Merge, never replace: the part can already carry providerOptions"; applyCacheControlToTools: "Merge so the tool's other provider options survive", and recreation "would drop toModelOutput and own symbol markers"; providerModelFactory.ts: a body that is not JSON is forwarded unchanged. ${CACHING_DOC}: a cache hit needs an identical prefix, so marking must change nothing else.`,
    limits:
      "Whether an eligible OpenAI route must carry the breakpoint is outside this law: the OpenAI helper may return no row. The wrapper's bodies are the Messages API bodies @ai-sdk/anthropic sends, and bodies that are not a JSON object.",
  },
  // Every shortcut in the owned code keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: helperArb,
    runs: 100,
    fixedSeeds: [1],
    states: [
      "signed reasoning last",
      "string row with options",
      "empty last message",
      "provider tool marked",
      "symbol tool marked",
      "deferred tool last",
      "body it cannot mark",
      "body not an object",
      "stripped body",
      "top-level marker",
      "off route",
      "OpenAI breakpoint route",
    ],
    constructed: [
      {
        name: "trailing signed reasoning",
        enters: ["signed reasoning last"],
        build: (base): HelperHistory => ({
          ...base,
          route: DIRECT,
          messages: [
            userRow,
            {
              role: "assistant",
              content: [
                { kind: "text", options: null },
                { kind: "reasoning", options: SIGNED },
              ],
              options: null,
            },
          ],
        }),
      },
      {
        name: "a string row with Anthropic options",
        enters: ["string row with options"],
        build: (base): HelperHistory => ({
          ...base,
          route: DIRECT,
          messages: [{ role: "user", content: "string", options: SIGNED }],
        }),
      },
      {
        name: "an empty last message",
        enters: ["empty last message"],
        build: (base): HelperHistory => ({
          ...base,
          route: DIRECT,
          messages: [userRow, { role: "assistant", content: [], options: null }],
        }),
      },
      {
        name: "a provider tool with a symbol last",
        enters: ["provider tool marked", "symbol tool marked"],
        build: (base): HelperHistory => ({
          ...base,
          route: DIRECT,
          tools: [
            { deferred: false, options: SIGNED, provider: false, symbol: false },
            { deferred: false, options: null, provider: true, symbol: true },
          ],
        }),
      },
      {
        name: "a deferred tool last",
        enters: ["deferred tool last", "symbol tool marked"],
        build: (base): HelperHistory => ({
          ...base,
          route: DIRECT,
          tools: [
            { deferred: false, options: SIGNED, provider: false, symbol: true },
            { deferred: true, options: NO_OPTIONS, provider: false, symbol: false },
          ],
        }),
      },
      ...CANNOT_MARK.map((kind) => ({
        name: `a body it cannot mark: ${kind}`,
        enters: ["body it cannot mark"],
        build: (base: HelperHistory): HelperHistory => ({
          ...base,
          body: { ...MESSAGES_BODY, kind },
        }),
      })),
      ...(["null", "array", "number"] as const).map((kind) => ({
        name: `a body that is not an object: ${kind}`,
        enters: ["body not an object"],
        build: (base: HelperHistory): HelperHistory => ({
          ...base,
          body: { ...MESSAGES_BODY, kind },
        }),
      })),
      {
        name: "a marked body under disableBetaFeatures",
        enters: ["stripped body", "top-level marker"],
        build: (base): HelperHistory => ({
          ...base,
          body: {
            ...MESSAGES_BODY,
            inject: false,
            tools: [{ deferred: true, marker: "5m" }],
            system: ["1h", null],
            topLevel: "1h",
          },
        }),
      },
      {
        name: "a top-level marker",
        enters: ["top-level marker"],
        build: (base): HelperHistory => ({
          ...base,
          body: {
            ...MESSAGES_BODY,
            ttl: null,
            topLevel: "1h",
            messages: [{ role: "user", content: [{ type: "text", marker: "1h" }] }],
          },
        }),
      },
      {
        name: "a route that keeps no Anthropic cache",
        enters: ["off route"],
        build: (base): HelperHistory => ({
          ...base,
          route: routeIndex("Google Gemini"),
          messages: [userRow],
          tools: [{ deferred: false, options: SIGNED, provider: false, symbol: false }],
        }),
      },
      {
        name: "the OpenAI breakpoint route",
        enters: ["OpenAI breakpoint route", "off route"],
        build: (base): HelperHistory => ({
          ...base,
          route: routeIndex("GPT-6.1 Sol"),
          stable: true,
        }),
      },
    ],
  },
  resolve: resolveHelpers,
  reached: helperReach,
  model: expectHelpers,
  driver: driveHelpers,
  check: checkHelpers,
  calibrations: [
    {
      name: "the reasoning signature dropped",
      law: FRAME,
      difference: "differs from",
      history: { constructed: "trailing signed reasoning" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "applyCacheControl") return observation;
          const call = structuredClone(observation.value as { output: Json });
          const part = recordsOf(recordsOf(call.output).at(-1)?.content).at(-1);
          const options = isJsonRecord(part?.providerOptions) ? part.providerOptions : undefined;
          if (isJsonRecord(options?.anthropic)) delete options.anthropic.signature;
          return { ...observation, value: call };
        }),
    },
  ],
});
