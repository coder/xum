/**
 * Property tests (tear) of Xum's Anthropic and OpenAI prompt-cache markers: every request Xum
 * sends carries only markers its provider accepts, on the stable prefix and with the turn's TTL,
 * and none where caching is off. They exercise the marking helpers of cacheStrategy.ts and the
 * Anthropic wire wrapper (providerModelFactory.ts, wrapFetchWithAnthropicCacheControl).
 *
 * Ported from the cacheStrategy oracle (@tanstack/oracles). Its laws, with their authorities:
 * - Accepted markers. https://platform.claude.com/docs/en/build-with-claude/prompt-caching (read
 *   2026-12-06): "You can define up to 4 cache breakpoints", the automatic (top-level) breakpoint
 *   "uses one of the 4 available breakpoint slots", thinking blocks "cannot be cached directly",
 *   "Empty text blocks cannot be cached", longer TTLs come before shorter ones. #3112 ("A maximum
 *   of 4 blocks with cache_control may be provided. Found 5."), #5266 (no marker on a deferred
 *   tool). Decision by Thomas Kosiewski, 2026-12-06: the wire never carries a top-level
 *   cache_control; Xum strips it and uses the extra's TTL as the turn's TTL.
 * - A growing chat reads its cache: a marker reads at most 20 lookback positions back (a run of
 *   tool_use or tool_result blocks is one), so a request that adds fewer than 20 positions keeps
 *   the previous prefix up to its last marker and marks within 19 positions of it. Growth of 20
 *   or more and the real history rebuild are out of scope (decision, 2026-12-06).
 * - Stable placement: turnContextAssembler.ts ("the stable block keeps the cache breakpoint",
 *   #5251) and applyCacheControlToTools (the "Last non-deferred tool only", #5262).
 * - One TTL: docs/config/providers.mdx (a per-agent value wins over the global cacheTtl), then
 *   getAnthropicCacheTtl (the per-model extra), else Anthropic's 5m default.
 * - Marker shape: "`ephemeral` is the only supported cache type"; ttl "5m" or "1h".
 * - No markers where caching is off: supportsAnthropicCache (ZDR, disableBetaFeatures),
 *   openaiExplicitPromptCachingAvailable (official direct OpenAI with API-key auth only; Xum
 *   supports only GPT-6 tiers), Bedrock gets no cache points (decision, 2026-12-06), each route's
 *   eligibility from its case in cacheStrategy.test.ts.
 * - The OpenAI breakpoint sits on the stable block, never on the volatile tail.
 * - Marking keeps everything else: the helpers merge ("Merge, never replace"), are idempotent,
 *   deterministic, never mutate or throw; the wrapper forwards what it cannot mark unchanged.
 *
 * The chats run turn by turn through the real @ai-sdk/anthropic and the real wrapper with
 * scripted replies and a fake fetch; the model reads only the plan (lookback positions, the last
 * non-deferred tool, the TTL sources in their documented order) and the routes table.
 */

import { expect } from "bun:test";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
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
import type { ProvidersConfigMap } from "@/common/orpc/types";
import {
  applyCacheControl,
  applyCacheControlToTools,
  createCachedSystemMessage,
  createOpenAICachedSystemMessage,
  getAnthropicCacheTtl,
  openaiExplicitPromptCachingAvailable,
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

const SEED = 1;

type Ttl = "5m" | "1h";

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
): Array<{ where: string; value: Json }> {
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
    const holders: Array<[string, JsonRecord]> = [[where, block]];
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
  const fetchImpl = (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonRecord);
    const content = replies[Math.min(next, replies.length - 1)];
    next += 1;
    const response = new Response(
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
    return Promise.resolve(response);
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
            execute: () => Promise.resolve(`ran ${spec.name}`),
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
  tools: Array<{ name: string; cacheControl: Json }>;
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
  const opened = { ...message, content: [restored, ...content] };
  return opened as ModelMessage;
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

/** `{ type: "ephemeral" }` with an optional ttl of 5m or 1h, and no other key. */
const isAnthropicMarker = (value: Json): boolean =>
  isJsonRecord(value) &&
  value.type === "ephemeral" &&
  Object.keys(value).every((key) => key === "type" || key === "ttl") &&
  (value.ttl === undefined || value.ttl === "5m" || value.ttl === "1h");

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
  const fetchImpl = (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Json);
    const response = new Response(
      JSON.stringify({ error: { type: "api_error", message: "oracle" } }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
    return Promise.resolve(response);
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
  const offRouteOptions = { anthropic: extraOptions(plan.extra) };
  await generateText({
    model: wireModel(plan.route, plan.ttl, fetchImpl),
    messages,
    ...(system === undefined ? {} : { system }),
    ...(plan.tools.length > 0 ? { tools } : {}),
    providerOptions: offRouteOptions as never,
    allowSystemInMessages: true,
    maxRetries: 0,
  });
}

/** Every key path in `value` whose key is one of `keys`, as `$.a[0].b`. */

/** Every key path in `value` whose key is one of `keys`, as `$.a[0].b`. */
const keyPaths = (value: Json, keys: ReadonlySet<string>): string[] =>
  keyValues(value, keys).map((entry) => entry.where);

const MARKER_KEYS: ReadonlySet<string> = new Set([
  "cache_control",
  "cacheControl",
  "cachePoint",
  "cache_point",
]);
const BREAKPOINT_KEYS: ReadonlySet<string> = new Set(["prompt_cache_breakpoint"]);
/** OpenAI's explicit breakpoint goes on a content block of the first input message. */
const FIRST_INPUT_BLOCK = /^\$\.(input|messages)\[0\]\.content\[\d+\]\.prompt_cache_breakpoint$/;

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
  tools: Array<{ deferred: boolean; marker: MarkerSpec }>;
  system: "none" | "string" | MarkerSpec[];
  messages: Array<{
    role: "user" | "assistant";
    content: "string" | Array<{ type: WireBlockType; marker: MarkerSpec }>;
  }>;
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

interface HelperPlan {
  route: Route;
  ttl: Ttl | null;
  stableText: string;
  /** The message array as data: the helpers' input, which the model reads too. */
  messages: JsonRecord[];
  tools: Array<HelperToolSpec & { name: string }>;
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
            execute: () => Promise.resolve(`ran ${spec.name}`),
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

async function sendThroughWrapper(plan: HelperPlan, text: string): Promise<WrapperObservation> {
  const forwarded: Array<{ init: RequestInit | undefined }> = [];
  const base = Object.assign((_input: unknown, init?: RequestInit) => {
    forwarded.push({ init });
    return Promise.resolve(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    );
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
  openaiSystems: Array<JsonRecord | null>;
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

/** A system-row helper's result as data: `null` (no row, as typed) is not `undefined`. */
const rowJson = (row: unknown): Json => (row === undefined ? "undefined" : toJson(row));

// --- Generators ------------------------------------------------------------------------------
// Small ranges, so boundaries (the 19/20 lookback edge, an empty list, a trailing deferred tool)
// come up often.

const ttlGen: Gen<Ttl | null> = gen.constantFrom<Ttl | null>(null, "5m", "1h");
const thinkingGen: Gen<Thinking> = gen.constantFrom<Thinking>("none", "signed", "redacted");
const fewOrMany = (few: number, many: number): Gen<number> =>
  gen.frequency([
    [6, gen.int(1, few)],
    [1, gen.int(few + 1, many)],
  ]);
const chatToolGen: Gen<ToolSpec> = gen.record({
  kind: gen.constantFrom<ToolSpec["kind"]>("function", "function", "function", "web_search"),
  deferred: gen.constantFrom(false, false, true),
});
const turnGen: Gen<TurnSpec> = gen.record({
  user: gen.record({
    shape: gen.constantFrom<UserShape>("text", "image", "string", "texts"),
    count: fewOrMany(3, MAX_PARTS),
  }),
  steps: gen.array(
    gen.record({
      calls: fewOrMany(3, MAX_CALLS),
      thinking: thinkingGen,
      text: gen.bool(),
      interleaved: gen.constantFrom(false, false, false, true),
    }),
    { maxLength: MAX_STEPS }
  ),
  final: thinkingGen,
});
const chatGen: Gen<ChatHistory> = gen.record({
  route: gen.int(0, CACHING_ROUTES.length - 1),
  side: gen.constantFrom(false, false, false, true),
  agentTtl: ttlGen,
  globalTtl: ttlGen,
  extra: gen.constantFrom<Extra>("none", "none", "ephemeral", "5m", "1h"),
  thinking: gen.bool(),
  stable: gen.constantFrom(true, true, true, false),
  volatile: gen.bool(),
  tailChange: gen.option(gen.int(0, MAX_TURNS - 1)),
  tools: gen.array(chatToolGen, { maxLength: MAX_TOOLS }),
  turns: gen.array(turnGen, { minLength: 1, maxLength: MAX_TURNS }),
  swap: gen.option(gen.record({ at: gen.int(1, MAX_STEPS), keepFrom: gen.int(0, MAX_STEPS - 1) })),
  staleDeferred: gen.constantFrom(false, false, true),
  upstream: gen.frequency<UpstreamMarker | null>([
    [3, gen.constant(null)],
    [
      1,
      gen.constantFrom<UpstreamMarker>(
        "ephemeral",
        "ttl 2h",
        "numeric ttl",
        "other type",
        "extra key",
        "no type"
      ),
    ],
  ]),
});

const markerSpecGen: Gen<MarkerSpec> = gen.constantFrom<MarkerSpec>(
  null,
  null,
  "ephemeral",
  "5m",
  "1h"
);
const optionsGen: Gen<OptionsSpec | null> = gen.option(
  gen.record({ signature: gen.bool(), marker: markerSpecGen, openai: gen.bool() })
);
const helperGen: Gen<HelperHistory> = gen.record({
  route: gen.int(0, ROUTES.length - 1),
  ttl: ttlGen,
  stable: gen.constantFrom(true, true, false),
  messages: gen.array(
    gen.record({
      role: gen.constantFrom<Role>("system", "user", "assistant", "assistant", "tool"),
      content: gen.oneOf(
        gen.constant("string" as const),
        gen.array(
          gen.record({
            kind: gen.constantFrom<PartKind>(
              "text",
              "reasoning",
              "tool-call",
              "tool-result",
              "file"
            ),
            options: optionsGen,
          }),
          { maxLength: 4 }
        )
      ),
      options: optionsGen,
    }),
    { maxLength: 4 }
  ),
  tools: gen.array(
    gen.record({
      deferred: gen.constantFrom(false, false, true),
      options: optionsGen,
      provider: gen.constantFrom(false, false, false, true),
      symbol: gen.bool(),
    }),
    { maxLength: 4 }
  ),
  body: gen.record({
    kind: gen.constantFrom<BodyKind>(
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
    inject: gen.constantFrom(true, true, false),
    ttl: ttlGen,
    tools: gen.array(
      gen.record({ deferred: gen.constantFrom(false, false, true), marker: markerSpecGen }),
      { maxLength: 3 }
    ),
    system: gen.oneOf(
      gen.constant("none" as const),
      gen.constant("string" as const),
      gen.array(markerSpecGen, { maxLength: 3 })
    ),
    messages: gen.array(
      gen.record({
        role: gen.constantFrom<"user" | "assistant">("user", "assistant"),
        content: gen.frequency<BodySpec["messages"][number]["content"]>([
          [1, gen.constant("string" as const)],
          [
            4,
            gen.array(
              gen.record({
                type: gen.constantFrom<WireBlockType>(
                  "text",
                  "thinking",
                  "tool_use",
                  "tool_result",
                  "image"
                ),
                marker: markerSpecGen,
              }),
              { minLength: 1, maxLength: 3 }
            ),
          ],
        ]),
      }),
      { maxLength: 3 }
    ),
    topLevel: markerSpecGen,
  }),
});

// --- Checks of the chat laws -------------------------------------------------------------------
// Each returns the law's violations, so a failure names every broken request at once.

const at = (request: RequestObservation) => `turn ${request.turn} request ${request.step}`;

/** Accepted markers: at most 4, none top-level, none uncacheable, no 1h after a 5m. */
function acceptedMarkerProblems(request: RequestObservation): string[] {
  const { markers } = wireLayout(request.body);
  const problems: string[] = [];
  if (request.body.cache_control !== undefined) problems.push("a top-level cache_control");
  if (markers.length > 4) problems.push(`${markers.length} markers, where Anthropic accepts 4`);
  let fiveMinutes: WireMarker | undefined;
  for (const marker of markers) {
    if (marker.blockType === "thinking" || marker.blockType === "redacted_thinking")
      problems.push(`${marker.where}, a ${marker.blockType} block, carries a marker`);
    if (marker.emptyText) problems.push(`${marker.where}, an empty text block, carries a marker`);
    if (marker.deferredTool) problems.push(`${marker.where}, a deferred tool, carries a marker`);
    if (marker.ttl === "1h" && fiveMinutes !== undefined)
      problems.push(`the 1h marker on ${marker.where} follows the 5m one on ${fiveMinutes.where}`);
    if (marker.ttl === "5m") fiveMinutes ??= marker;
  }
  return problems.map((problem) => `${at(request)}: ${problem}`);
}

/** Marker shape: `{ type: "ephemeral" }` with a 5m or 1h ttl at most, and nothing else. */
function markerShapeProblems(request: RequestObservation): string[] {
  return keyValues(request.body, new Set(["cache_control"]))
    .filter((marker) => !isAnthropicMarker(marker.value))
    .map((marker) => `${at(request)}: ${marker.where} is ${JSON.stringify(marker.value)}`);
}

/** The markers Xum put in a prompt: message-level and part-level `anthropic.cacheControl`. */
function promptMarkers(prompt: Json): Array<{ where: string; cacheControl: Json }> {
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

/** One TTL: every marker on the wire and in the prompt carries the turn's TTL. */
function oneTtlProblems(plan: ChatPlan, request: RequestObservation): string[] {
  const ttl = turnTtl(plan);
  const wire = wireLayout(request.body).markers.map((m) => ({ where: m.where, ttl: m.ttl }));
  if (request.body.cache_control !== undefined)
    wire.push({ where: "top-level cache_control", ttl: ttlOf(request.body.cache_control) });
  // A deferred tool that kept its marker reaches the SDK as it came (the wire strips it).
  const prompt = plan.staleDeferred
    ? []
    : [
        ...promptMarkers(request.prompt),
        ...request.tools
          .filter((entry) => entry.cacheControl !== null)
          .map((entry) => ({
            where: `prompt tool ${entry.name}`,
            cacheControl: entry.cacheControl,
          })),
      ].map((marker) => ({ where: marker.where, ttl: ttlOf(marker.cacheControl) }));
  return [...wire, ...prompt]
    .filter((marker) => marker.ttl !== ttl)
    .map(
      (marker) => `${at(request)}: ${marker.where} carries ${marker.ttl}, the turn's TTL is ${ttl}`
    );
}

/** Stable placement: the stable block and the last non-deferred tool marked, the tail not. */
function placementProblems(plan: ChatPlan, request: RequestObservation): string[] {
  const problems: string[] = [];
  const { blocks } = wireLayout(request.body);
  const volatileTexts = [plan.volatileText, plan.tailText].filter((text) => text !== null);
  if (!plan.side && plan.stableText !== "") {
    const system = blocks.filter((block) => block.where.startsWith("system:"));
    const stable = system.find((block) => block.text === plan.stableText);
    if (stable?.marked !== true)
      problems.push(`the stable system block is ${stable ? "unmarked" : "missing"}`);
    const volatile = system.find(
      (block) => block.marked && volatileTexts.includes(block.text ?? "")
    );
    if (volatile) problems.push(`the volatile system block ${volatile.where} carries a marker`);
    for (const message of recordsOf(request.prompt)) {
      if (message.role !== "system") continue;
      const marked = anthropicCacheControlOf(message.providerOptions) !== null;
      if (message.content === plan.stableText && !marked)
        problems.push("the stable system row Xum hands to the SDK is unmarked");
      if (request.step === 0 && message.content === plan.volatileText && marked)
        problems.push("the volatile system row Xum hands to the SDK carries a marker");
    }
  }
  const expected = markedToolOf(plan);
  const want = JSON.stringify(expected === null ? [] : [expected]);
  const wireNames = blocks
    .filter((block) => block.where.startsWith("tool:") && block.marked)
    .map((block) => block.where.slice("tool:".length));
  if (JSON.stringify(wireNames) !== want)
    problems.push(`the wire marks the tools [${wireNames.join(", ")}], not ${want}`);
  const promptNames = request.tools
    .filter((entry) => entry.cacheControl !== null)
    .map((entry) => entry.name);
  // A deferred tool that kept its marker reaches the SDK as it came; only the wire is judged.
  if (!plan.side && !plan.staleDeferred && JSON.stringify(promptNames) !== want)
    problems.push(`Xum hands the SDK the marked tools [${promptNames.join(", ")}], not ${want}`);
  return problems.map((problem) => `${at(request)}: ${problem}`);
}

/** A growing chat reads its cache: the prefix up to the last write kept, a read within 19. */
function readsCacheProblems(plan: ChatPlan, requests: readonly RequestObservation[]): string[] {
  const planned = plannedRequests(plan);
  const problems: string[] = [];
  for (let i = 1; i < requests.length; i++) {
    const growth = planned[i].growth;
    // A swap starts a new prefix, and a request that adds 20 positions or more is out of reach.
    if (growth === null || growth >= 20 || (planned[i].swapped && !planned[i - 1].swapped))
      continue;
    const earlier = wireLayout(requests[i - 1].body).blocks;
    const later = wireLayout(requests[i].body).blocks;
    const write = earlier.findLastIndex((block) => block.marked);
    if (write < 0) {
      problems.push(`${at(requests[i - 1])}: no marker, so it writes no cache entry`);
      continue;
    }
    const changed = earlier
      .slice(0, write + 1)
      .findIndex((block, j) => later[j]?.key !== block.key);
    if (changed >= 0) {
      problems.push(
        `${at(requests[i])}: ${earlier[changed].where} differs inside the cached prefix`
      );
      continue;
    }
    const positions = lookbackPositions(later);
    const reads = later.some(
      (block, j) => block.marked && j >= write && positions[j] - positions[write] <= 19
    );
    if (!reads)
      problems.push(`${at(requests[i])}: no marker within 19 positions of ${earlier[write].where}`);
  }
  return problems;
}

async function runChatObserved(plan: ChatPlan) {
  const observations: Array<{ checkpoint: string; value: unknown }> = [];
  const observe = (checkpoint: string, value: unknown) => observations.push({ checkpoint, value });
  try {
    await runChat(plan, observe);
  } catch (error) {
    observe("chat error", errorText(error));
  }
  return {
    errors: observations.filter((o) => o.checkpoint.endsWith(" error")).map((o) => o.value),
    requests: observations
      .filter((o) => o.checkpoint.includes(" request "))
      .map((o) => o.value as RequestObservation),
  };
}

// --- Constructed chats (the oracle's named histories) ------------------------------------------

const FN: ToolSpec = { kind: "function", deferred: false };
const DEFERRED: ToolSpec = { kind: "function", deferred: true };
const WEB: ToolSpec = { kind: "web_search", deferred: false };
const STEP: StepSpec = { calls: 1, thinking: "none", text: false, interleaved: false };
const TEXT_USER: UserSpec = { shape: "text", count: 1 };
const turnOf = (
  steps: StepSpec[] = [],
  user: UserSpec = TEXT_USER,
  final: Thinking = "none"
): TurnSpec => ({ user, steps, final });
const CHAT_BASE: ChatHistory = {
  route: 0,
  side: false,
  agentTtl: null,
  globalTtl: null,
  extra: "none",
  thinking: false,
  stable: true,
  volatile: true,
  tailChange: null,
  tools: [FN],
  turns: [turnOf()],
  swap: null,
  staleDeferred: false,
  upstream: null,
};
const chat = (change: Partial<ChatHistory>): ChatHistory => ({ ...CHAT_BASE, ...change });
const CONSTRUCTED_CHATS: ChatHistory[] = [
  // Every caching route once, with a tool step, thinking and both system blocks.
  ...CACHING_ROUTES.map((_, route) =>
    chat({
      route,
      thinking: true,
      tools: [FN, DEFERRED, WEB, FN],
      turns: [turnOf([{ ...STEP, thinking: "signed", text: true }], TEXT_USER, "signed"), turnOf()],
    })
  ),
  chat({ extra: "1h", tools: [FN, FN], turns: [turnOf([STEP, STEP])] }),
  chat({
    tailChange: 0,
    tools: [FN, FN],
    turns: [turnOf([STEP, STEP])],
    swap: { at: 1, keepFrom: 0 },
  }),
  chat({ side: true, tools: [FN, DEFERRED], turns: [turnOf([STEP]), turnOf()] }),
  chat({
    staleDeferred: true,
    extra: "5m",
    tools: [FN, DEFERRED, DEFERRED],
    turns: [turnOf([STEP])],
  }),
  chat({
    staleDeferred: true,
    extra: "1h",
    tools: [DEFERRED, DEFERRED],
    turns: [turnOf(), turnOf()],
  }),
  chat({
    thinking: true,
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
  // The lookback edge: 19 positions are in reach, 20 are not.
  chat({ turns: [turnOf(), turnOf([], { shape: "texts", count: MAX_PARTS - 1 })] }),
  chat({ turns: [turnOf(), turnOf([], { shape: "texts", count: MAX_PARTS })] }),
  chat({ turns: [turnOf([{ ...STEP, calls: MAX_CALLS, interleaved: true }]), turnOf()] }),
  chat({ turns: [turnOf([{ ...STEP, calls: 9, interleaved: true }]), turnOf()] }),
  chat({ turns: [turnOf([STEP, STEP, STEP])], swap: { at: 2, keepFrom: 1 } }),
  chat({
    tools: [FN, FN],
    turns: [turnOf([STEP, { ...STEP, calls: 3, text: true }]), turnOf([STEP])],
  }),
  // The TTL sources in their documented order.
  chat({ agentTtl: "5m", globalTtl: "1h", extra: "1h", turns: [turnOf([STEP])] }),
  chat({ globalTtl: "1h", turns: [turnOf([STEP]), turnOf()] }),
  chat({ extra: "1h", turns: [turnOf([STEP])] }),
  chat({ agentTtl: "1h", turns: [turnOf([STEP, STEP])], swap: { at: 1, keepFrom: 0 } }),
  chat({ side: true, globalTtl: "1h", turns: [turnOf([STEP])] }),
  // Upstream markers of every shape.
  chat({ upstream: "other type", globalTtl: "1h", turns: [turnOf([STEP]), turnOf()] }),
  chat({ upstream: "ttl 2h", turns: [turnOf(), turnOf()] }),
  chat({ upstream: "extra key", agentTtl: "5m" }),
  chat({ upstream: "numeric ttl" }),
  chat({ upstream: "no type", extra: "1h" }),
  chat({ tools: [FN, DEFERRED], stable: false, volatile: false, turns: [turnOf([STEP])] }),
  chat({ tools: [DEFERRED], turns: [turnOf(), turnOf()] }),
  chat({ tools: [FN, WEB], turns: [turnOf([STEP])] }),
];

const chatProperty = property(chatGen, async (history, cx) => {
  const plan = resolveChat(history);
  cx.collect(plan.turns.some((turn) => turn.steps.length > 0) ? "tool step" : "no tool step");
  const { errors, requests } = await runChatObserved(plan);
  expect(errors, "chat-throws-nothing").toEqual([]);
  expect(requests.length, "chat-sends-every-scripted-request").toBe(plannedRequests(plan).length);
  expect(requests.flatMap(markerShapeProblems), "marker-shape").toEqual([]);
  expect(
    requests.flatMap((request) => placementProblems(plan, request)),
    "stable-placement"
  ).toEqual([]);
  // A restored part's upstream marker is one more marker, with its own TTL in the prompt (the
  // SDK passes it on): only the marker-shape law judges a chat that has one.
  if (plan.upstream === null) {
    expect(requests.flatMap(acceptedMarkerProblems), "accepted-markers").toEqual([]);
    expect(
      requests.flatMap((request) => oneTtlProblems(plan, request)),
      "one-ttl"
    ).toEqual([]);
  }
  expect(readsCacheProblems(plan, requests), "growing-chat-reads-cache").toEqual([]);
});

propTest(
  "every Anthropic request of a chat carries accepted markers, on the stable prefix, with the turn's TTL, and reads its cache",
  { seed: SEED, maxRuns: 40 },
  CONSTRUCTED_CHATS.reduce((p, history) => p.example([history]), chatProperty)
);

// --- Routes where caching is off: one request per route through its own SDK --------------------

function noMarkerProblems(plan: OffRoutePlan, request: OffRouteObservation): string[] {
  if (request.body === null) return [`no request reached the wire: ${request.error ?? "none"}`];
  const problems = keyPaths(request.body, MARKER_KEYS).map((path) => `a cache marker at ${path}`);
  const breakpoints = keyPaths(request.body, BREAKPOINT_KEYS);
  if (!plan.route.openaiBreakpoint && breakpoints.length > 0)
    problems.push(`an OpenAI breakpoint at ${breakpoints.join(", ")}`);
  if (breakpoints.length > 1) problems.push(`${breakpoints.length} OpenAI breakpoints`);
  problems.push(
    ...breakpoints
      .filter((path) => !FIRST_INPUT_BLOCK.test(path))
      .map((path) => `the OpenAI breakpoint sits at ${path}, not on the first input message`)
  );
  return problems;
}

/** The OpenAI breakpoint on the stable block: exactly one, explicit, on the stable text. */
function stableBreakpointProblems(plan: OffRoutePlan, request: OffRouteObservation): string[] {
  if (!isJsonRecord(request.body)) return ["no request reached the wire"];
  const breakpoints = keyValues(request.body, BREAKPOINT_KEYS);
  if (!plan.route.openaiBreakpoint || plan.stableText === "")
    return breakpoints.map((b) => `an OpenAI breakpoint at ${b.where}`);
  if (breakpoints.length !== 1) return [`${breakpoints.length} OpenAI breakpoints, where 1`];
  const [breakpoint] = breakpoints;
  const paths = stableBreakpointPaths(request.body, plan.stableText);
  return [
    ...(paths.includes(breakpoint.where) ? [] : [`the breakpoint sits at ${breakpoint.where}`]),
    ...(sameJson(breakpoint.value, { mode: "explicit" })
      ? []
      : [`the breakpoint is ${JSON.stringify(breakpoint.value)}`]),
  ];
}

const offRouteProperty = property(gen.int(0, OFF_ROUTE_HISTORIES.length - 1), async (index) => {
  const plan = resolveOffRoute(OFF_ROUTE_HISTORIES[index]);
  const observations: OffRouteObservation[] = [];
  await driveOffRoute(plan, (_checkpoint, value) =>
    observations.push(value as OffRouteObservation)
  );
  const [request] = observations;
  expect(
    noMarkerProblems(plan, request),
    `no-markers-where-caching-is-off: ${plan.route.name}`
  ).toEqual([]);
  expect(
    stableBreakpointProblems(plan, request),
    `openai-breakpoint-on-the-stable-block: ${plan.route.name}`
  ).toEqual([]);
});

propTest(
  "no cache marker reaches the wire of a route where caching is off, and OpenAI's one breakpoint sits on the stable block",
  { seed: SEED, maxRuns: 1 },
  OFF_ROUTE_HISTORIES.reduce((p, _, index) => p.example([index]), offRouteProperty)
);

// --- The helpers and the wrapper as functions ------------------------------------------------

/** The wrapper's documented output for a markable Messages body (see markAnthropicCacheBody). */
function wrapperWireProblems(plan: HelperPlan, history: HelperHistory, forwarded: Json): string[] {
  if (!isJsonRecord(forwarded)) return ["the forwarded body is not an object"];
  const markers = keyValues(forwarded, new Set(["cache_control"]));
  // disableBetaFeatures (ZDR): "Remove every cache marker the request pipeline may have serialized".
  if (!plan.body.inject)
    return markers.map((marker) => `ZDR body keeps a marker at ${marker.where}`);
  const problems: string[] = [];
  if (forwarded.cache_control !== undefined) problems.push("a top-level cache_control");
  const tools = recordsOf(forwarded.tools);
  tools.forEach((entry, i) => {
    if (entry.defer_loading === true && entry.cache_control !== undefined)
      problems.push(`deferred tool ${i} carries a marker`);
  });
  const lastTool = tools.findLast((entry) => entry.defer_loading !== true);
  if (lastTool !== undefined && lastTool.cache_control === undefined)
    problems.push("the last non-deferred tool is unmarked");
  const newest = recordsOf(recordsOf(forwarded.messages).at(-1)?.content).at(-1);
  if (newest?.cache_control === undefined) problems.push("the newest block is unmarked");
  // The request's TTL, else the extra's (top-level) TTL, is on every marker.
  const topLevel = markerJson(history.body.topLevel);
  const extraTtl = topLevel?.ttl === "5m" || topLevel?.ttl === "1h" ? topLevel.ttl : null;
  const ttl = plan.body.ttl ?? extraTtl;
  for (const marker of markers) {
    if (!isAnthropicMarker(marker.value))
      problems.push(`${marker.where} is ${JSON.stringify(marker.value)}`);
    else if (ttl !== null && isJsonRecord(marker.value) && marker.value.ttl !== ttl)
      problems.push(`${marker.where} carries ${JSON.stringify(marker.value.ttl)}, not ${ttl}`);
  }
  // Markers appear only where one was, on the last non-deferred tool and on the newest block.
  const before = JSON.parse(plan.body.text) as JsonRecord;
  const marked = (body: JsonRecord) =>
    new Set(keyValues(body, new Set(["cache_control"])).map((marker) => marker.where));
  const had = marked(before);
  const lastToolIndex = tools.findLastIndex((entry) => entry.defer_loading !== true);
  const messages = recordsOf(forwarded.messages);
  const lastMessage = messages.length - 1;
  const newestPath = `$.messages[${lastMessage}].content[${recordsOf(messages.at(-1)?.content).length - 1}].cache_control`;
  for (const where of marked(forwarded)) {
    if (
      !had.has(where) &&
      where !== `$.tools[${lastToolIndex}].cache_control` &&
      where !== newestPath
    )
      problems.push(`a new marker at ${where}`);
  }
  return problems;
}

/** The Messages body @ai-sdk/anthropic sends: its last message ends with a content block. */
const markableBody = (history: HelperHistory): boolean => {
  const last = history.body.messages.at(-1);
  return (
    history.body.kind === "messages" && Array.isArray(last?.content) && last.content.length > 0
  );
};

const helperProperty = property(helperGen, async (history, cx) => {
  const plan = resolveHelpers(history);
  const expected = expectHelpers(plan);
  const { modelString, providersConfig, routeProvider, openaiWireFormat } = plan.route;
  cx.collect(plan.route.anthropicCache ? "anthropic cache route" : "off route");

  // Each route's eligibility, case by case from cacheStrategy.test.ts.
  expect(
    supportsAnthropicCache(modelString, providersConfig),
    `anthropic-eligibility: ${plan.route.name}`
  ).toBe(plan.route.anthropicCache);
  expect(
    openaiExplicitPromptCachingAvailable(modelString, routeProvider, providersConfig, {
      openaiWireFormat,
    }),
    `openai-eligibility: ${plan.route.name}`
  ).toBe(plan.route.openaiBreakpoint);

  // applyCacheControl: only the last part's marker changes; idempotent, deterministic, pure.
  const input = structuredClone(plan.messages) as unknown as ModelMessage[];
  const output = applyCacheControl(input, modelString, plan.ttl, providersConfig);
  expect(canonical(toJson(output)), "messages-marked-as-documented").toBe(
    canonical(expected.messages)
  );
  expect(
    canonical(toJson(applyCacheControl(output, modelString, plan.ttl, providersConfig))),
    "messages-idempotent"
  ).toBe(canonical(toJson(output)));
  expect(
    canonical(toJson(applyCacheControl(input, modelString, plan.ttl, providersConfig))),
    "messages-deterministic"
  ).toBe(canonical(toJson(output)));
  expect(canonical(toJson(input)), "messages-input-unmutated").toBe(canonical(plan.messages));

  // The system rows: Anthropic's marked stable row, OpenAI's one explicit breakpoint.
  const anthropicRow = () =>
    rowJson(createCachedSystemMessage(plan.stableText, modelString, plan.ttl, providersConfig));
  expect(canonical(anthropicRow()), "anthropic-stable-row").toBe(canonical(expected.system));
  expect(canonical(anthropicRow()), "anthropic-stable-row-deterministic").toBe(
    canonical(expected.system)
  );
  const openaiRow = () =>
    rowJson(
      createOpenAICachedSystemMessage(
        plan.stableText,
        modelString,
        routeProvider,
        providersConfig,
        {
          openaiWireFormat,
        }
      )
    );
  // The stable-block law: the eligible route with stable text gets the row, any other none.
  const openaiExpected = expected.openaiSystems.at(-1) ?? null;
  expect(canonical(openaiRow()), "openai-stable-row").toBe(canonical(openaiExpected));
  expect(canonical(openaiRow()), "openai-stable-row-deterministic").toBe(canonical(openaiExpected));

  // applyCacheControlToTools: one tool's marker changes, every other key and tool survives.
  const tools = helperTools(plan);
  const before = observeTools(tools, tools);
  const markedTools = applyCacheControlToTools(tools, modelString, plan.ttl, providersConfig);
  const got = observeTools(tools, markedTools);
  expect(got.names, "tools-keep-their-names").toEqual(before.names);
  for (const name of before.names) {
    if (expected.markedTool?.name !== name) {
      expect(got.same[name], `unmarked-tool-kept-as-is: ${name}`).toBe(true);
      continue;
    }
    const gotTool = got.tools[name] as { keys: string[]; types: JsonRecord; providerOptions: Json };
    const had = before.tools[name] as { keys: string[]; types: JsonRecord };
    expect(canonical(gotTool.providerOptions), `marked-tool-options: ${name}`).toBe(
      canonical(expected.markedTool.providerOptions)
    );
    expect(canonical(gotTool.types), `marked-tool-keeps-its-keys: ${name}`).toBe(
      canonical({ ...had.types, providerOptions: "object" })
    );
  }
  for (const [label, again] of [
    [
      "tools-idempotent",
      observeTools(
        markedTools,
        applyCacheControlToTools(markedTools, modelString, plan.ttl, providersConfig)
      ),
    ],
    [
      "tools-deterministic",
      observeTools(tools, applyCacheControlToTools(tools, modelString, plan.ttl, providersConfig)),
    ],
  ] as const) {
    expect(canonical(toJson(again.tools)), label).toBe(canonical(toJson(got.tools)));
  }
  expect(canonical(toJson(observeTools(tools, tools))), "tools-input-unmutated").toBe(
    canonical(toJson(before))
  );

  // The wrapper: markers aside it forwards the body as it came; idempotent and deterministic.
  const wrapped = await sendThroughWrapper(plan, plan.body.text);
  if (CANNOT_MARK.includes(plan.body.kind)) {
    expect(wrapped.sameInit, `wrapper-forwards-what-it-cannot-mark: ${plan.body.kind}`).toBe(true);
    return;
  }
  if (plan.body.inject && plan.body.kind === "messages" && !markableBody(history)) {
    expect(wrapped.sameInit, "wrapper-forwards-a-body-it-cannot-mark").toBe(true);
  }
  expect(wrapped.forwarded, "wrapper-forwards-a-body").not.toBeNull();
  const forwarded = wrapped.forwarded ?? "";
  expect(unmarked(forwarded), "wrapper-changes-only-markers").toBe(unmarked(plan.body.text));
  expect((await sendThroughWrapper(plan, plan.body.text)).forwarded, "wrapper-deterministic").toBe(
    forwarded
  );
  if (plan.body.kind !== "messages") return;
  const again = await sendThroughWrapper(plan, forwarded);
  expect(canonical(JSON.parse(again.forwarded ?? "null") as Json), "wrapper-idempotent").toBe(
    canonical(JSON.parse(forwarded) as Json)
  );
  if (markableBody(history) || !plan.body.inject) {
    expect(
      wrapperWireProblems(plan, history, JSON.parse(forwarded) as Json),
      "wrapper-wire"
    ).toEqual([]);
  }
});

/** A rich input every route gets once: signed reasoning last, a provider tool, a deferred one. */
const HELPER_BASE: HelperHistory = {
  route: DIRECT,
  ttl: "1h",
  stable: true,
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
  tools: [
    { deferred: false, options: SIGNED, provider: false, symbol: true },
    { deferred: false, options: null, provider: true, symbol: false },
    { deferred: true, options: NO_OPTIONS, provider: false, symbol: false },
  ],
  body: {
    ...MESSAGES_BODY,
    tools: [
      { deferred: false, marker: "5m" },
      { deferred: true, marker: "ephemeral" },
    ],
    system: [null, "1h"],
    topLevel: "1h",
  },
};
const helper = (change: Partial<HelperHistory>): HelperHistory => ({ ...HELPER_BASE, ...change });
const CONSTRUCTED_HELPERS: HelperHistory[] = [
  ...ROUTES.map((_, route) => helper({ route })),
  ...ROUTES.map((_, route) => helper({ route, ttl: null, stable: false })),
  helper({ messages: [{ role: "user", content: "string", options: SIGNED }] }),
  helper({ messages: [userRow, { role: "assistant", content: [], options: null }] }),
  helper({
    tools: [
      { deferred: false, options: SIGNED, provider: false, symbol: false },
      { deferred: false, options: null, provider: true, symbol: true },
    ],
  }),
  helper({ tools: [{ deferred: true, options: SIGNED, provider: false, symbol: true }] }),
  ...CANNOT_MARK.map((kind) => helper({ body: { ...MESSAGES_BODY, kind } })),
  ...(["null", "array", "number"] as const).flatMap((kind) =>
    [true, false].map((inject) => helper({ body: { ...MESSAGES_BODY, kind, inject } }))
  ),
  helper({ body: { ...HELPER_BASE.body, inject: false } }),
  helper({ body: { ...HELPER_BASE.body, ttl: null } }),
  helper({ body: { ...HELPER_BASE.body, ttl: "5m", topLevel: "ephemeral" } }),
  helper({
    body: {
      ...MESSAGES_BODY,
      ttl: null,
      topLevel: null,
      tools: [{ deferred: false, marker: "1h" }],
    },
  }),
  helper({ body: { ...MESSAGES_BODY, messages: [] } }),
  helper({
    body: { ...MESSAGES_BODY, system: "string", messages: [{ role: "user", content: "string" }] },
  }),
  helper({
    body: {
      ...MESSAGES_BODY,
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", marker: "5m" },
            { type: "text", marker: null },
          ],
        },
      ],
    },
  }),
];

propTest(
  "the marking helpers and the wire wrapper change only the marker they set, on the routes the table names",
  { seed: SEED, maxRuns: 150 },
  CONSTRUCTED_HELPERS.reduce((p, history) => p.example([history]), helperProperty)
);

// --- The turn's TTL ---------------------------------------------------------------------------

type ExtraShape =
  | "none"
  | "not a record"
  | "marker not a record"
  | "no ttl"
  | "5m"
  | "1h"
  | "2h"
  | "300";
const EXTRA_OPTIONS: Record<ExtraShape, Record<string, unknown>> = {
  none: {},
  "not a record": { anthropic: "on" },
  "marker not a record": { anthropic: { cacheControl: "ephemeral" } },
  "no ttl": { anthropic: { cacheControl: { type: "ephemeral" } } },
  "5m": { anthropic: { cacheControl: { type: "ephemeral", ttl: "5m" } } },
  "1h": { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
  "2h": { anthropic: { cacheControl: { type: "ephemeral", ttl: "2h" } } },
  "300": { anthropic: { cacheControl: { type: "ephemeral", ttl: 300 } } },
};

propTest(
  "the turn's TTL is the agent's on a cache-capable model, else the global one, else the extra's",
  { seed: SEED, maxRuns: 200 },
  property(
    gen.int(0, ROUTES.length - 1),
    ttlGen,
    ttlGen,
    gen.constantFrom<ExtraShape>(...(Object.keys(EXTRA_OPTIONS) as ExtraShape[])),
    (routeIndex, agentTtl, globalTtl, extra) => {
      const route = ROUTES[routeIndex];
      const providerOptions = EXTRA_OPTIONS[extra];
      // getAnthropicCacheTtl: a TTL Anthropic accepts, from the extra's cacheControl, else none.
      const extraTtl = extra === "5m" || extra === "1h" ? extra : undefined;
      expect(getAnthropicCacheTtl(providerOptions), "extra-ttl").toBe(extraTtl);
      const resolved = resolveTurnAnthropicCacheTtl({
        agentCacheTtl: agentTtl ?? undefined,
        modelString: route.modelString,
        providersConfig: route.providersConfig ?? {},
        muxProviderOptions: globalTtl ? { anthropic: { cacheTtl: globalTtl } } : {},
        providerOptions,
      });
      const agentWins = agentTtl !== null && route.anthropicCache;
      expect(resolved, `turn-ttl: ${route.name}`).toBe(
        agentWins ? agentTtl : (globalTtl ?? extraTtl)
      );
      // The wire's TTL: the running agent's, read per request, over the configured one.
      const source = wireAnthropicCacheTtl(
        globalTtl ?? undefined,
        agentTtl === null ? undefined : { getAnthropicCacheTtlOverride: () => agentTtl }
      );
      expect(typeof source === "function" ? source() : source, "wire-ttl").toBe(
        agentTtl ?? globalTtl ?? undefined
      );
    }
  )
);
