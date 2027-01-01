import {
  normalizeAnthropicBaseURL,
  normalizeOpenAICompatibleBaseURL,
} from "@/common/utils/providers/baseUrl";
export {
  normalizeAnthropicBaseURL,
  normalizeOpenAICompatibleBaseURL,
} from "@/common/utils/providers/baseUrl";
import assert from "node:assert";
import { createHash, createPrivateKey } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Effect } from "effect";
import type { createOpenAI as CreateOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import type { XaiProviderOptions } from "@ai-sdk/xai";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { wrapLanguageModel, type LanguageModel } from "ai";
import {
  anthropicRejectsDisabledThinking,
  isGpt6LunaModel,
  isGrokFrontierModel,
  openaiGptTier,
  type ThinkingLevel,
} from "@/common/types/thinking";
import { Ok, Err } from "@/common/types/result";
import type { Result } from "@/common/types/result";
import type { SendMessageError } from "@/common/types/errors";
import {
  PROVIDER_REGISTRY,
  PROVIDER_DEFINITIONS,
  isValidProvider,
  type ProviderName,
} from "@/common/constants/providers";
import {
  isEvaluationProvider,
  type EvaluationProviderName,
} from "@/common/utils/ai/evaluationModels";
import { computeConfigFingerprint } from "@/node/services/evaluation/evaluationDigest";
import {
  evaluationModelFromLanguageModel,
  withTypeSafeScoreLevelLabels,
  installInnerBillingCapture,
  type EvaluationModelInstance,
} from "@/node/services/evaluation/evaluationService";
import {
  CODEX_ENDPOINT,
  CODEX_OAUTH_ROUTED_HEADER,
  isCodexOauthAllowedModel,
} from "@/common/constants/codexOAuth";
import { parseCodexOauthAuth } from "@/node/utils/codexOauthAuth";
import type { Config, ProviderConfig, ProvidersConfig } from "@/node/config";
import { ProvidersConfigStore } from "@/node/config";
import type { MuxProviderOptions } from "@/common/types/providerOptions";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import {
  ServiceTierSchema,
  type ServiceTier,
  type XAIServiceTier,
} from "@/common/config/schemas/providersConfig";
import {
  OpenAICyberAccessProgramSchema,
  type OpenAICyberAccessProgram,
} from "@/common/types/openaiAccessPrograms";
import {
  openaiModelSupportsServiceTier,
  openaiServiceTierAvailable,
} from "@/common/utils/ai/openaiProviderOptionsAvailability";
import { anthropicFastModeAvailable } from "@/common/utils/ai/anthropicFastMode";
import { resolveConfigBaseUrl } from "@/common/utils/providers/baseUrl";
import { isProviderDisabledInConfig } from "@/common/utils/providers/isProviderDisabled";
import {
  customProviderWireOrigin,
  isBuiltInProvider,
  isCustomProviderConfig,
} from "@/common/utils/providers/customProviders";
import { createGatewayRouting } from "@/common/utils/providers/gatewayModelCatalog";
import { isPlainObject } from "@/common/utils/isPlainObject";
import {
  maybeGetProviderModelEntryId,
  resolveModelForMetadata,
} from "@/common/utils/providers/modelEntries";
import {
  isCopilotModelAccessible,
  selectCopilotApiMode,
  toCopilotModelId,
} from "@/common/utils/copilot/modelRouting";
import { CopilotResponsesLanguageModel } from "@/node/services/copilot/copilotResponsesLanguageModel";
import type { ProviderService } from "@/node/services/providerService";
import type { CodexOauthService } from "@/node/services/codexOauthService";
import type { CoderOauthService } from "@/node/services/coderOauthService";
import {
  CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE,
  coderAibridgeBaseUrl,
  coderGatewayWireProtocol,
  parseCoderGatewayProviders,
  resolveCoderGatewayProvider,
  resolveCoderWireCanonicalModel,
} from "@/common/constants/coderOAuth";
import { resolveCoderGatewayMetadataModel } from "@/common/utils/providers/coderGatewayMetadata";
import type { DevToolsService } from "@/node/services/devToolsService";
import {
  mapEventStreamLines,
  wrapFetchWithGeminiThoughts,
} from "@/node/services/geminiThoughtsFetch";
import {
  captureAndStripDevToolsHeader,
  recordPromptCacheWire,
  resolveDevToolsCaptureBody,
} from "@/node/services/devToolsHeaderCapture";
import { createDevToolsMiddleware } from "@/node/services/devToolsMiddleware";
import { createToolInputDepthGuardMiddleware } from "@/node/services/toolInputDepthGuardMiddleware";
import { mapToolSubschemas } from "@/common/utils/tools/schemaSanitizer";
import { createToolSchemaCompactionMiddleware } from "@/node/services/toolSchemaCompactionMiddleware";
import {
  attachLanguageModelCleanup,
  moveLanguageModelCleanup,
} from "@/node/services/languageModelCleanup";
import { createOpenAIWebSocketTransportFetch } from "@/node/services/openAIWebSocketTransportFetch";
import { log } from "@/node/services/log";
import type { TimelineRecorder } from "@/node/services/timelineRecorder";
import {
  PromptCachePrefixMonitor,
  type PromptCacheRouteIdentity,
  type PromptCacheTurnScope,
} from "@/node/services/promptCachePrefixMonitor";
import {
  canPricePromptCache,
  isPromptCacheKeepWarmOn,
} from "@/node/services/promptCacheKeepWarm/createPromptCacheKeepWarm";
import type { PromptCacheKeepWarm } from "@/node/services/promptCacheKeepWarm/promptCacheKeepWarm";
import {
  isSessionTapeReplayMode,
  SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE,
} from "@/node/services/sessionTapes/sessionTapeReplaySource";
import { isMockAiMode, MOCK_AI_MODEL_REFUSED_MESSAGE } from "@/node/services/mock/mockAiMode";
import { resolveProviderOptionsNamespaceKey } from "@/common/utils/ai/providerOptions";
import { resolveRoute, type RouteContext } from "@/common/routing";
import {
  getExplicitGatewayPrefix as getExplicitGatewayProvider,
  normalizeToCanonical,
} from "@/common/utils/ai/models";
import { parseAnthropicCacheTtl, type AnthropicCacheTtl } from "@/common/utils/ai/cacheStrategy";
import { resolveXumEnvironmentValue } from "@/common/compat/legacyMux";
import {
  XUM_APP_ATTRIBUTION_TITLE,
  XUM_APP_ATTRIBUTION_URL,
  XUM_OPENROUTER_SESSION_ID_PREFIX,
} from "@/constants/appAttribution";
import { TYPESAFE_PROVIDER_KEY } from "@/constants/autoModelRouting";
import {
  MAX_CREDENTIAL_FILE_BYTES,
  resolveCustomProviderCredentials,
  resolveProviderCredentials,
  resolveTypeSafeCredentials,
  type ProviderRequirementError,
} from "@/node/utils/providerRequirements";
import type { Dispatcher } from "undici";
import { providerDispatcher } from "@/node/utils/network/providerDispatcher";
import packageJson from "../../../package.json";

// Extend RequestInit with undici-specific dispatcher property (Node.js only)
type RequestInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

const xumVersionFromEnv = (() => {
  const value = resolveXumEnvironmentValue("VERSION", process.env)?.trim();
  return value && value.length > 0 ? value : undefined;
})();

const xumVersionFromPackageJson = (() => {
  if (typeof packageJson.version !== "string") {
    return undefined;
  }
  const value = packageJson.version.trim();
  return value.length > 0 ? value : undefined;
})();

// Stable default User-Agent for AI provider requests. XUM_VERSION is canonical;
// the transition helper also accepts MUX_VERSION from existing launch scripts.
export const XUM_AI_PROVIDER_USER_AGENT = `xum/${
  xumVersionFromEnv ?? xumVersionFromPackageJson ?? "dev"
}`;

assert(
  XUM_AI_PROVIDER_USER_AGENT.length > "xum/".length,
  "XUM_AI_PROVIDER_USER_AGENT must include a non-empty version"
);

/**
 * Resolve the header source for provider fetch calls.
 *
 * When fetch is called with a Request object, that Request may already carry
 * auth/content headers. Preserve those unless init.headers is explicitly provided,
 * matching fetch override semantics.
 */
export function resolveAIProviderHeaderSource(
  input: RequestInfo | URL,
  init?: RequestInit
): HeadersInit | undefined {
  if (init?.headers != null) {
    return init.headers;
  }

  return input instanceof Request ? input.headers : undefined;
}

/**
 * Build request headers for provider fetch calls.
 *
 * Always includes Xum attribution in User-Agent while preserving provider SDK info
 * for downstream diagnostics and compatibility.
 * Exported for testing.
 */
export function buildAIProviderRequestHeaders(existingHeaders: HeadersInit | undefined): Headers {
  const headers = new Headers(existingHeaders);
  const existingUserAgent = headers.get("user-agent")?.trim();

  if (!existingUserAgent) {
    headers.set("User-Agent", XUM_AI_PROVIDER_USER_AGENT);
    return headers;
  }

  assert(existingUserAgent.length > 0, "existingUserAgent should be non-empty after trim");

  // Avoid duplicating prefix when callers already include Xum attribution.
  if (
    existingUserAgent !== XUM_AI_PROVIDER_USER_AGENT &&
    !existingUserAgent.startsWith(`${XUM_AI_PROVIDER_USER_AGENT} `)
  ) {
    headers.set("User-Agent", `${XUM_AI_PROVIDER_USER_AGENT} ${existingUserAgent}`);
  }

  return headers;
}

/**
 * Default fetch function with unlimited timeouts for AI streaming.
 * Uses undici Agent to remove artificial timeout limits while still
 * respecting user cancellation via AbortSignal.
 *
 * Note: If users provide custom fetch in providers.jsonc, they are
 * responsible for configuring timeouts appropriately. Custom fetch
 * implementations using undici should set bodyTimeout: 0 and
 * headersTimeout: 0 to prevent BodyTimeoutError on long-running
 * reasoning models.
 */
const defaultFetchWithUnlimitedTimeout = (async (
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  const headerSource = resolveAIProviderHeaderSource(input, init);
  const headers = buildAIProviderRequestHeaders(headerSource);

  // Capture final request headers for DevTools if a synthetic step ID is present.
  // This runs after buildAIProviderRequestHeaders so the Xum user-agent is included.
  // The synthetic header is stripped before the request is sent.
  captureAndStripDevToolsHeader(headers, await resolveDevToolsCaptureBody(headers, input, init));

  // dispatcher is a Node.js undici-specific property for custom HTTP agents
  const requestInit: RequestInitWithDispatcher = {
    ...(init ?? {}),
    headers,
    dispatcher: providerDispatcher,
  };
  return fetch(input, requestInit);
}) as typeof fetch;

export function resolveOpenAIWebSocketResponsesUrl(baseURL: unknown): string | undefined {
  const resolvedBaseURL = resolveConfigBaseUrl({ baseURL });
  if (resolvedBaseURL == null) {
    return undefined;
  }

  const url = new URL(resolvedBaseURL);
  if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else {
    throw new Error(`Unsupported OpenAI WebSocket base URL protocol: ${url.protocol}`);
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/responses`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Force frontier Grok Responses onto store=false by default (ZDR-safe).
 * Applied for both direct xAI and gateway-routed Grok so callers that omit
 * providerOptions (identity generation, memory harvest, headless tools) never
 * hit the upstream store=true default. Explicit request-level store wins.
 */
function injectGrokStoreDefault(
  model: Parameters<typeof injectProviderOptionsDefaults>[0],
  configuredStore: unknown
): void {
  injectProviderOptionsDefaults(model, "xai", {
    store: typeof configuredStore === "boolean" ? configuredStore : false,
  });
}

/** Keep creation-time defaults on the model for callers that omit providerOptions. */
function injectProviderOptionsDefaults(
  model: {
    doStream: (options: never) => unknown;
    doGenerate: (options: never) => unknown;
  },
  namespace: string,
  defaults: Record<string, unknown>,
  liveOverrides?: () => Record<string, unknown>
): void {
  interface CallOptions {
    providerOptions?: Record<string, unknown>;
  }
  const injectDefaults = <T extends CallOptions>(options: T): T => ({
    ...options,
    providerOptions: {
      ...options.providerOptions,
      // Request-level values win over the model's pinned defaults.
      [namespace]: {
        ...defaults,
        ...(options.providerOptions?.[namespace] as Record<string, unknown> | undefined),
        // A chat-local speed change supersedes its already-prepared request options.
        ...liveOverrides?.(),
      },
    },
  });

  // LanguageModelV4 method types are invariant on options; cast through a local
  // structural type so we can wrap doStream/doGenerate without dragging AI SDK
  // generics into this factory helper.
  const mutableModel = model as {
    doStream: (options: CallOptions) => unknown;
    doGenerate: (options: CallOptions) => unknown;
  };
  const originalDoStream = mutableModel.doStream.bind(mutableModel);
  const originalDoGenerate = mutableModel.doGenerate.bind(mutableModel);
  mutableModel.doStream = (options) => originalDoStream(injectDefaults(options));
  mutableModel.doGenerate = (options) => originalDoGenerate(injectDefaults(options));
}

/**
 * Add xAI's service_tier request field until @ai-sdk/xai exposes it directly.
 * Priority Processing is a scheduling/billing choice, not a separate model id.
 */
export function wrapFetchWithXAIServiceTier(
  baseFetch: typeof fetch,
  serviceTier?: XAIServiceTier,
  // A chat's mid-turn speed change applies to its next request, like the OpenAI tier.
  getLiveServiceTier?: () => XAIServiceTier | undefined
): typeof fetch {
  if (getLiveServiceTier == null) return wrapFetchWithServiceTier(baseFetch, serviceTier);
  return wrapFetchWithJsonBodyPatch(baseFetch, (body) => {
    const tier = getLiveServiceTier() ?? serviceTier;
    return tier == null ? body : { ...body, service_tier: tier };
  });
}

/** xAI has only Standard and Priority; any other chat tier pick means Standard there. */
function toXAIServiceTier(tier: ServiceTier | undefined): XAIServiceTier | undefined {
  if (tier == null) return undefined;
  return tier === "priority" ? "priority" : "default";
}

type GetServiceTierOverride = () => ServiceTier | undefined;

/**
 * Speed belongs to the chat, like its reasoning level, so its pick drives every Fast-mode
 * provider; a chat without a pick inherits each provider's preference. The pick travels as
 * the OpenAI tier, and a live mid-turn pick wins over the one the request was built with.
 */
function readChatServiceTier(
  muxProviderOptions: MuxProviderOptions | undefined,
  getServiceTierOverride: GetServiceTierOverride | undefined
): ServiceTier | undefined {
  return ServiceTierSchema.safeParse(
    getServiceTierOverride?.() ?? muxProviderOptions?.openai?.serviceTier
  ).data;
}

/**
 * Whether the route's request is built by @ai-sdk/anthropic, the only SDK here that sends
 * `speed`: a Coder instance on the Anthropic wire, a custom anthropic-messages provider, or the
 * built-in anthropic provider at any base URL.
 */
function buildsWithAnthropicSdk(route: {
  isCoderGatewayModel: boolean;
  coderWire: { origin: string } | null;
  customProviderType: string | null;
  providerName: string;
}): boolean {
  if (route.isCoderGatewayModel) return route.coderWire?.origin === "anthropic";
  if (route.customProviderType !== null) return route.customProviderType === "anthropic-messages";
  return route.providerName === "anthropic";
}

/**
 * Anthropic `speed` for a model that supports Fast mode: pinned from the pick of the chat, task or
 * sub-agent, and like the OpenAI tier, a mid-turn pick applies to the next call. Without a pick
 * there is no Fast: the old provider-wide `anthropic.speed` default reached every route and
 * background call (titles, helpers), which an endpoint without Fast mode then rejected, so it is
 * no longer read. None when the caller opts out (refusal-fallback hops): see CreateModelOptions.
 */
function resolveAnthropicFastMode(
  chatServiceTier: ServiceTier | undefined,
  opts: Pick<CreateModelOptions, "getServiceTierOverride" | "withoutAnthropicFastMode"> | undefined
): { defaults: { speed?: "fast" }; liveOverrides?: () => { speed?: "fast" } } | undefined {
  if (opts?.withoutAnthropicFastMode === true) return undefined;
  const getServiceTierOverride = opts?.getServiceTierOverride;
  const pinned = chatServiceTier === "priority";
  if (getServiceTierOverride == null) return pinned ? { defaults: { speed: "fast" } } : undefined;
  return {
    defaults: pinned ? { speed: "fast" } : {},
    liveOverrides: () => {
      const tier = getServiceTierOverride();
      if (tier == null) return {};
      return { speed: tier === "priority" ? "fast" : undefined };
    },
  };
}

/**
 * xAI `service_tier` for one model: an explicit request tier, then (frontier Grok only, the
 * models with Fast mode) the chat's pick, then the provider preference.
 */
function resolveXAIServiceTier(input: {
  requestTier: XAIServiceTier | null | undefined;
  configuredTier: unknown;
  chatServiceTier: ServiceTier | undefined;
  followsChat: boolean;
  getServiceTierOverride: GetServiceTierOverride | undefined;
}): { serviceTier?: XAIServiceTier; getLiveServiceTier?: () => XAIServiceTier | undefined } {
  const configuredTier =
    input.configuredTier === "default" || input.configuredTier === "priority"
      ? input.configuredTier
      : undefined;
  // An explicit request tier wins, also over a live mid-turn chat change.
  if (input.requestTier != null) return { serviceTier: input.requestTier };
  if (!input.followsChat) return { serviceTier: configuredTier };
  const getServiceTierOverride = input.getServiceTierOverride;
  return {
    serviceTier: toXAIServiceTier(input.chatServiceTier) ?? configuredTier,
    getLiveServiceTier:
      getServiceTierOverride && (() => toXAIServiceTier(getServiceTierOverride())),
  };
}

function wrapFetchWithServiceTier(baseFetch: typeof fetch, serviceTier?: string): typeof fetch {
  if (serviceTier == null) {
    return baseFetch;
  }
  return wrapFetchWithJsonBodyPatch(baseFetch, (body) => ({ ...body, service_tier: serviceTier }));
}

/** Rewrite JSON POST bodies after the provider SDK has serialized them. */
function wrapFetchWithJsonBodyPatch(
  baseFetch: typeof fetch,
  patchBody: (body: Record<string, unknown>) => Record<string, unknown>
): typeof fetch {
  const patchedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    if (init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
      return baseFetch(input, init);
    }

    try {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      const headers = new Headers(init.headers);
      headers.delete("content-length");
      return baseFetch(input, {
        ...init,
        headers,
        body: JSON.stringify(patchBody(body)),
      });
    } catch {
      return baseFetch(input, init);
    }
  };

  return Object.assign(patchedFetch, baseFetch) as typeof fetch;
}

/**
 * Gemini's OpenAI-compatible endpoint streams each tool call whole in its own
 * chunk, with an id but no `index`. @ai-sdk/openai's chat chunk schema
 * requires the index, so every Gemini tool-call turn through a Coder gateway
 * failed with "Type validation failed". Fill it in from the call id (an id-less
 * continuation delta keeps the previous index) before the SDK parses the stream.
 */
function wrapFetchWithChatToolCallIndexes(baseFetch: typeof fetch): typeof fetch {
  const indexedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const response = await baseFetch(input, init);
    if (
      response.body == null ||
      response.headers.get("content-type")?.includes("text/event-stream") !== true
    ) {
      return response;
    }

    const indexesById = new Map<string, number>();
    let previousIndex: number | undefined;
    const indexToolCalls = (line: string): string => {
      if (!line.startsWith("data:") || !line.includes('"tool_calls"')) {
        return line;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(line.slice("data:".length));
      } catch {
        return line;
      }
      if (!isPlainObject(chunk) || !Array.isArray(chunk.choices)) {
        return line;
      }
      let changed = false;
      for (const choice of chunk.choices) {
        const toolCalls =
          isPlainObject(choice) && isPlainObject(choice.delta) ? choice.delta.tool_calls : null;
        if (!Array.isArray(toolCalls)) {
          continue;
        }
        for (const toolCall of toolCalls) {
          if (!isPlainObject(toolCall) || typeof toolCall.index === "number") {
            continue;
          }
          const id = typeof toolCall.id === "string" && toolCall.id ? toolCall.id : null;
          let index = id == null ? previousIndex : indexesById.get(id);
          if (index == null) {
            index = indexesById.size;
            if (id != null) {
              indexesById.set(id, index);
            }
          }
          toolCall.index = index;
          previousIndex = index;
          changed = true;
        }
      }
      return changed ? `data: ${JSON.stringify(chunk)}` : line;
    };

    return mapEventStreamLines(response, response.body, indexToolCalls);
  };

  return Object.assign(indexedFetch, baseFetch) as typeof fetch;
}

/**
 * Model for a Coder instance on an OpenAI wire other than google-typed ones.
 * The gateway intercepts both /responses and /chat/completions: real OpenAI
 * upstreams use Responses, compatible upstreams use Chat.
 */
function createCoderOpenAIWireModel(
  createOpenAI: typeof CreateOpenAI,
  options: {
    wire: "openai-responses" | "openai-chat";
    baseURL: string;
    modelId: string;
    fetch: typeof fetch;
    serviceTierAvailable: boolean;
    capabilityModel: string;
  }
): LanguageModelV4 {
  const createCoderModel = (fetch: typeof globalThis.fetch) => {
    const provider = createOpenAI({
      apiKey: "coder", // placeholder; real auth injected by the fetch wrapper
      baseURL: options.baseURL,
      fetch,
    });
    return options.wire === "openai-responses"
      ? provider.responses(options.modelId)
      : provider.chat(options.modelId);
  };
  if (options.wire === "openai-responses") {
    return createOpenAIModelWithPreservedOptions(createCoderModel, options.fetch, {
      serviceTierAvailable: options.serviceTierAvailable,
      wireModelId: options.modelId,
    });
  }
  // Chat upstreams include Gemini's OpenAI compatibility layer behind
  // openai-compat instances.
  const coderModel = createOpenAIModelWithPreservedOptions(
    createCoderModel,
    wrapFetchWithChatToolCallIndexes(options.fetch),
    { serviceTierAvailable: options.serviceTierAvailable, wireModelId: options.modelId }
  );
  return clampGpt6ChatCompletionsToolReasoning(
    reportChatCompletionsServiceTier(coderModel),
    options.capabilityModel
  );
}

/**
 * Request body for google-typed Coder instances. @ai-sdk/openai-compatible
 * replays reasoning as reasoning_content on assistant messages; drop it, as
 * @ai-sdk/openai (this route's previous client) did, because Gemini's
 * compatibility layer takes thoughts back only as tool-call thought signatures,
 * which stay.
 */
function toGeminiOpenAICompatBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) {
    return body;
  }
  return {
    ...body,
    messages: body.messages.map((message: unknown) => {
      if (!isPlainObject(message) || message.role !== "assistant") {
        return message;
      }
      const { reasoning_content: _reasoning, ...rest } = message;
      return rest;
    }),
  };
}

/** Set reasoning effort "none" on either OpenAI wire format's request body. */
function withOpenAINoneReasoningEffort(body: Record<string, unknown>): Record<string, unknown> {
  if ("messages" in body) {
    return { ...body, reasoning_effort: "none" };
  }
  const reasoning =
    typeof body.reasoning === "object" && body.reasoning !== null ? body.reasoning : {};
  return { ...body, reasoning: { ...reasoning, effort: "none" } };
}

/** Select a Daybreak access program on Responses bodies; Chat Completions has no such field. */
function withOpenAICyberAccessProgram(
  body: Record<string, unknown>,
  cyber: OpenAICyberAccessProgram
): Record<string, unknown> {
  if ("messages" in body) return body;
  const accessPrograms =
    typeof body.access_programs === "object" && body.access_programs !== null
      ? body.access_programs
      : {};
  return { ...body, access_programs: { ...accessPrograms, cyber } };
}

/**
 * Names of the function tools a call leaves without a strict mode. Since 4.0.77
 * (2abd503), @ai-sdk/openai sends `strict: false` for them on Responses; before, it
 * omitted the key, and OpenAI then applies strict mode, which schemaSanitizer's
 * nullable widening of optional properties is built for. Chat Completions still
 * omits an unset `strict`, and its tools carry no top-level `name`.
 */
function unsetStrictFunctionToolNames(
  tools: LanguageModelV4CallOptions["tools"]
): ReadonlySet<string> {
  return new Set(
    (tools ?? []).flatMap((tool) =>
      tool.type === "function" && tool.strict === undefined ? [tool.name] : []
    )
  );
}

/** Drop the SDK's defaulted `strict: false` from those Responses function tools. */
function withoutDefaultedToolStrict(
  body: Record<string, unknown>,
  names: ReadonlySet<string>
): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body;
  return {
    ...body,
    tools: body.tools.map((tool: unknown) => {
      if (!isPlainObject(tool) || tool.strict !== false || tool.type !== "function") return tool;
      if (typeof tool.name !== "string" || !names.has(tool.name)) return tool;
      const { strict: _defaulted, ...rest } = tool;
      return rest;
    }),
  };
}

/**
 * A model whose Responses requests omit `strict` on the function tools a call left
 * unset (see unsetStrictFunctionToolNames). A model on another wire is returned as
 * built. Per-call models keep concurrent calls' tool sets independent.
 */
function withUnsetToolStrictOmitted(
  createModel: (fetch: typeof globalThis.fetch) => LanguageModelV4,
  baseFetch: typeof fetch
): LanguageModelV4 {
  const model = createModel(baseFetch);
  // `${providerName}.responses` is the SDK's provider id for its Responses model.
  if (!model.provider.endsWith(".responses")) return model;
  const modelForCall = (params: LanguageModelV4CallOptions): LanguageModelV4 => {
    const names = unsetStrictFunctionToolNames(params.tools);
    if (names.size === 0) return model;
    return createModel(
      wrapFetchWithJsonBodyPatch(baseFetch, (body) => withoutDefaultedToolStrict(body, names))
    );
  };
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: ({ params }) => modelForCall(params).doGenerate(params),
      wrapStream: ({ params }) => modelForCall(params).doStream(params),
    },
  });
}

/**
 * Preserve OpenAI request options that @ai-sdk/openai drops or defaults by model-name
 * capability checks, without rewriting the raw model/endpoint routing identity.
 */
function createOpenAIModelWithPreservedOptions(
  createSdkModel: (fetch: typeof globalThis.fetch) => LanguageModelV4,
  baseFetch: typeof fetch,
  options: {
    serviceTierAvailable: boolean;
    wireModelId: string;
    /** Only the direct OpenAI API accepts access_programs. */
    cyberAccessProgramAvailable?: boolean;
  }
): LanguageModelV4 {
  // Every model built here, per-call ones included, omits an unset tool `strict`.
  const createModel = (fetch: typeof globalThis.fetch) =>
    withUnsetToolStrictOmitted(createSdkModel, fetch);
  const model = createModel(baseFetch);
  // @ai-sdk/openai (through at least 4.0.72) allowlists GPT-6 reasoning efforts
  // without "none" and silently strips it, but Luna accepts "none" and OpenAI
  // requires it for Chat Completions function calling (the other GPT-6 tiers
  // genuinely reject it, and Xum never requests it there). Without this, Chat
  // agent turns fail and Responses "off" silently runs at the API default effort. This lives in Xum
  // runtime code rather than a bun patch because npm installs of the published
  // package would not apply a bun patch.
  const preserveNoneEffort = isGpt6LunaModel(options.wireModelId);
  if (
    !options.serviceTierAvailable &&
    !preserveNoneEffort &&
    !options.cyberAccessProgramAvailable
  ) {
    return model;
  }

  const createPreservingCall = (params: LanguageModelV4CallOptions) => {
    const openaiOptions = params.providerOptions?.openai;
    const tier = options.serviceTierAvailable
      ? ServiceTierSchema.optional().parse(openaiOptions?.serviceTier)
      : undefined;
    const noneEffort = preserveNoneEffort && openaiOptions?.reasoningEffort === "none";
    // buildProviderOptions' private Cyber key. @ai-sdk/openai through 4.0.83 has
    // no access_programs option and its schema drops unknown keys, so serialize it here.
    const cyber = options.cyberAccessProgramAvailable
      ? OpenAICyberAccessProgramSchema.optional().parse(openaiOptions?.cyberAccessProgram)
      : undefined;
    if (tier == null && !noneEffort && cyber == null) return undefined;
    // The SDK drops tiers for opaque gateway aliases and "none" for GPT-6 IDs.
    // Serialize them after SDK capability checks instead. Per-call adapters keep
    // concurrent requests' overrides independent.
    let callFetch = wrapFetchWithServiceTier(baseFetch, tier);
    if (noneEffort) {
      callFetch = wrapFetchWithJsonBodyPatch(callFetch, withOpenAINoneReasoningEffort);
    }
    if (cyber != null) {
      callFetch = wrapFetchWithJsonBodyPatch(callFetch, (body) =>
        withOpenAICyberAccessProgram(body, cyber)
      );
    }
    return {
      model: createModel(callFetch),
      params: {
        ...params,
        providerOptions: {
          ...params.providerOptions,
          openai: {
            ...openaiOptions,
            ...(tier != null && { serviceTier: undefined }),
            // Omit it from SDK options so the SDK does not emit an unsupported warning.
            ...(noneEffort && { reasoningEffort: undefined }),
          },
        },
      },
    };
  };
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: ({ params, doGenerate }) => {
        const call = createPreservingCall(params);
        return call ? call.model.doGenerate(call.params) : doGenerate();
      },
      wrapStream: ({ params, doStream }) => {
        const call = createPreservingCall(params);
        return call ? call.model.doStream(call.params) : doStream();
      },
    },
  });
}

// Ollama servers before v0.6.6 (ollama/ollama#9434) parse a tool schema `type` only as a string,
// on /api/chat and on the OpenAI-compatible /v1 (both decode the same Go structs), so one `type`
// array fails the whole request. zod >= 4.5 emits nullable fields as `type: [X, "null"]` (MCP
// schemas can too), so these routes send the equivalent `anyOf`.
function typeArrayToAnyOf(out: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(out.type)) return out;
  const { type: types, ...rest } = out as { type: unknown[]; allOf?: unknown };
  if (types.length === 1) return { ...rest, type: types[0] };
  const union = types.map((type) => ({ type }));
  if (!("anyOf" in rest)) return { ...rest, anyOf: union };
  // An existing anyOf is a separate constraint: the type union joins it via allOf.
  return {
    ...rest,
    allOf: [...(Array.isArray(rest.allOf) ? (rest.allOf as unknown[]) : []), { anyOf: union }],
  };
}

/**
 * The wrapped model reports specificationVersion "v4" (ollama-ai-provider-v2 4.x does too, #5372),
 * so DevTools records these requests when it is on, as on the Copilot route. That is intended
 * (#6083): recording does not change the request.
 */
function withToolTypeArraysAsAnyOf(model: Parameters<typeof wrapLanguageModel>[0]["model"]) {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      transformParams: ({ params }) => {
        const tools = params.tools?.map((tool) =>
          tool.type === "function"
            ? {
                ...tool,
                inputSchema: mapToolSubschemas(
                  tool.inputSchema,
                  typeArrayToAnyOf
                ) as typeof tool.inputSchema,
              }
            : tool
        );
        return Promise.resolve({ ...params, tools });
      },
    },
  });
}

/**
 * GPT-6 Luna Chat Completions accepts function calling only with
 * reasoning_effort "none". buildProviderOptions clamps the options agent turns
 * record and send, but headless tool loops (Dream consolidation, memory
 * harvest, refine, sidebar status) call streamText with tools and no provider
 * options, so nothing requests "none" and the API defaults to medium. The model
 * boundary is the one place every caller's tools are known, so it fills in
 * "none" for tool-bearing requests that requested no effort; tool-free requests
 * and explicit caller efforts are left alone. Wrap this OUTSIDE
 * createOpenAIModelWithPreservedOptions: the injected "none" must be visible
 * to that wrapper's body patch, or the SDK strips it.
 */
function clampGpt6ChatCompletionsToolReasoning(
  model: LanguageModelV4,
  capabilityModel: string
): LanguageModelV4 {
  if (!isGpt6LunaModel(capabilityModel)) return model;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      transformParams: ({ params }) =>
        Promise.resolve(
          params.tools?.length && params.providerOptions?.openai?.reasoningEffort == null
            ? {
                ...params,
                providerOptions: {
                  ...params.providerOptions,
                  openai: { ...params.providerOptions?.openai, reasoningEffort: "none" },
                },
              }
            : params
        ),
    },
  });
}

/**
 * @ai-sdk/openai's Chat Completions adapter never copies the response's
 * service_tier into providerMetadata, so usage through a Coder openai-compat
 * instance priced at base rates even when the upstream billed Fast (#4786).
 * Read the tier the upstream reported (response body, or raw stream chunks
 * requested internally and hidden from callers that did not ask for them) and
 * surface it the way the Responses adapter does. Never infer a tier from the
 * request: compatible upstreams may ignore OpenAI tiers, so an unreported tier
 * keeps base pricing.
 */
function reportChatCompletionsServiceTier(model: LanguageModelV4): LanguageModelV4 {
  const withTier = <T extends { providerMetadata?: SharedV4ProviderMetadata }>(
    part: T,
    serviceTier: string | undefined
  ): T =>
    serviceTier == null
      ? part
      : {
          ...part,
          providerMetadata: {
            ...part.providerMetadata,
            openai: { ...part.providerMetadata?.openai, serviceTier },
          },
        };
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        const result = await doGenerate();
        return withTier(result, readReportedServiceTier(result.response?.body));
      },
      wrapStream: async ({ params, model: inner }) => {
        const result = await inner.doStream({ ...params, includeRawChunks: true });
        let serviceTier: string | undefined;
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
              transform(part, controller) {
                if (part.type === "raw") {
                  serviceTier = readReportedServiceTier(part.rawValue) ?? serviceTier;
                  if (params.includeRawChunks !== true) return;
                }
                controller.enqueue(part.type === "finish" ? withTier(part, serviceTier) : part);
              },
            })
          ),
        };
      },
    },
  });
}

function readReportedServiceTier(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tier = (value as { service_tier?: unknown }).service_tier;
  return typeof tier === "string" && tier !== "" ? tier : undefined;
}

type FetchWithBunExtensions = typeof fetch & {
  preconnect?: typeof fetch extends { preconnect: infer P } ? P : unknown;
  certificate?: typeof fetch extends { certificate: infer C } ? C : unknown;
};

const globalFetchWithExtras = fetch as FetchWithBunExtensions;
const defaultFetchWithExtras = defaultFetchWithUnlimitedTimeout as FetchWithBunExtensions;

if (typeof globalFetchWithExtras.preconnect === "function") {
  defaultFetchWithExtras.preconnect = globalFetchWithExtras.preconnect.bind(globalFetchWithExtras);
}

if (typeof globalFetchWithExtras.certificate === "function") {
  defaultFetchWithExtras.certificate =
    globalFetchWithExtras.certificate.bind(globalFetchWithExtras);
}

// ---------------------------------------------------------------------------
// Fetch wrappers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A block of a Messages API body that can hold a cache marker. */
interface AnthropicWireBlock {
  cache_control?: unknown;
  content?: unknown;
  defer_loading?: unknown;
}

/**
 * The Messages API body @ai-sdk/anthropic sends. Any other shape throws while it is marked, and
 * the wrapper forwards it unchanged.
 */
interface AnthropicMessagesBody {
  [key: string]: unknown;
  cache_control?: unknown;
  tools?: AnthropicWireBlock[];
  system?: AnthropicWireBlock[];
  messages: Array<{ content: AnthropicWireBlock[] }>;
}

/** Anthropic's one marker shape: "`ephemeral` is the only supported cache type". */
interface AnthropicCacheMarker {
  type: "ephemeral";
  /** None takes Anthropic's 5m default (JSON drops an undefined ttl). */
  ttl: AnthropicCacheTtl | undefined;
}

/**
 * The marker for a block that holds `existing`: the request's TTL, else a TTL Anthropic accepts
 * that the block already had, so a second pass over the wrapper's own body changes nothing.
 * Nothing else of an upstream marker survives.
 */
function anthropicCacheMarker(
  existing: unknown,
  cacheTtl: AnthropicCacheTtl | undefined
): AnthropicCacheMarker {
  return {
    type: "ephemeral",
    ttl: cacheTtl ?? parseAnthropicCacheTtl(isRecord(existing) ? existing.ttl : undefined),
  };
}

/**
 * Visits every block of the body that can hold a cache marker: the tools, the system blocks,
 * the messages' content blocks and their nested content (a tool_result's).
 */
function forEachAnthropicCacheMarkerHolder(
  json: AnthropicMessagesBody,
  visit: (holder: AnthropicWireBlock) => void
): void {
  const visitEntry = (entry: AnthropicWireBlock): void => {
    visit(entry);
    if (Array.isArray(entry.content)) {
      for (const part of entry.content as AnthropicWireBlock[]) {
        visitEntry(part);
      }
    }
  };

  for (const entries of [json.tools, json.system, json.messages]) {
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        visitEntry(entry);
      }
    }
  }
}

/**
 * Remove every cache marker the request pipeline may have serialized. ZDR
 * enforcement happens HERE, at the wire, so no upstream eligibility check is
 * load-bearing for the global anthropic disableBetaFeatures flag.
 */
function stripAnthropicCacheControlMarkers(json: AnthropicMessagesBody): void {
  forEachAnthropicCacheMarkerHolder(json, (holder) => {
    delete holder.cache_control;
  });
}

/**
 * Puts the request's TTL on every existing cache marker, in Anthropic's one marker shape.
 * Anthropic rejects a request whose ttl=1h marker follows a ttl=5m one (order: tools, system,
 * messages), so a marker serialized upstream with another TTL (a per-model extra, a
 * continuous-compaction prefix) must not keep it. An identical prefix still reads its cache
 * entry across a TTL change, so this costs no cache hit.
 */
function setAnthropicCacheMarkerTtl(
  json: AnthropicMessagesBody,
  cacheTtl: AnthropicCacheTtl | undefined
) {
  forEachAnthropicCacheMarkerHolder(json, (holder) => {
    if (holder.cache_control !== undefined) {
      holder.cache_control = anthropicCacheMarker(holder.cache_control, cacheTtl);
    }
  });
}

/**
 * Adds the wrapper's own markers: the last non-deferred tool (caches all tool definitions) and
 * the newest block, the last message's last block (caches the entire conversation).
 */
function injectAnthropicCacheMarkers(
  json: AnthropicMessagesBody,
  cacheTtl: AnthropicCacheTtl | undefined
) {
  const tools = json.tools ?? [];
  const lastTool = tools.findLast((tool) => tool.defer_loading !== true);
  if (lastTool) lastTool.cache_control = anthropicCacheMarker(lastTool.cache_control, cacheTtl);
  // Anthropic rejects cache_control on a defer_loading tool (#5262), so none may keep one, even a
  // marker the tool kept from before tool search deferred it.
  for (const tool of tools) {
    if (tool.defer_loading === true) delete tool.cache_control;
  }
  const lastMessage = json.messages[json.messages.length - 1];
  const newest = lastMessage.content[lastMessage.content.length - 1];
  newest.cache_control = anthropicCacheMarker(newest.cache_control, cacheTtl);
}

type AnthropicCacheTtlSource =
  | AnthropicCacheTtl
  | null
  | undefined
  | (() => AnthropicCacheTtl | null | undefined);

/**
 * The last wire-shaping step: strip every marker (ZDR), or add the wrapper's markers and put
 * the TTL on every marker.
 *
 * The body never keeps a top-level cache_control. The SDK sends a providerOptions extra's
 * `cacheControl` (providers.jsonc modelParameters) there, Anthropic counts it as one of the 4
 * breakpoints, and from a turn's second step on the explicit markers use all 4 (#3112: "A
 * maximum of 4 blocks with cache_control may be provided. Found 5."). Its TTL stays the
 * request's when no other is set, as getAnthropicCacheTtl reads it for the helpers' markers.
 */
function finalizeAnthropicCacheMarkers(
  json: AnthropicMessagesBody,
  injectCacheControl: boolean,
  cacheTtlSource: AnthropicCacheTtlSource
): void {
  const extra = json.cache_control;
  delete json.cache_control;
  if (!injectCacheControl) {
    stripAnthropicCacheControlMarkers(json);
    return;
  }
  const cacheTtl =
    (typeof cacheTtlSource === "function" ? cacheTtlSource() : cacheTtlSource) ??
    parseAnthropicCacheTtl(isRecord(extra) ? extra.ttl : undefined);
  injectAnthropicCacheMarkers(json, cacheTtl);
  setAnthropicCacheMarkerTtl(json, cacheTtl);
}

/** The running agent's TTL wins over the configured one, read per request (see CreateModelOptions). */
export function wireAnthropicCacheTtl(
  configured: AnthropicCacheTtl | undefined,
  opts: CreateModelOptions | undefined
): AnthropicCacheTtlSource {
  const getOverride = opts?.getAnthropicCacheTtlOverride;
  return getOverride ? () => getOverride() ?? configured : configured;
}

/**
 * The Anthropic request body with Xum's cache markers, or undefined when the wrapper must forward
 * the request unchanged: not a POST with a JSON body, or a body that is not a Messages API body.
 * When injectCacheControl is false (beta features disabled), existing markers are STRIPPED
 * instead (see stripAnthropicCacheControlMarkers).
 */
function markAnthropicCacheBody(
  init: RequestInit,
  injectCacheControl: boolean,
  cacheTtl: AnthropicCacheTtlSource
): AnthropicMessagesBody | undefined {
  // Only modify POST requests with JSON body
  if (init.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
    return undefined;
  }
  try {
    const json = JSON.parse(init.body) as AnthropicMessagesBody;
    finalizeAnthropicCacheMarkers(json, injectCacheControl, cacheTtl);
    return json;
  } catch {
    // A body that is not a Messages API body cannot be marked; forward it unchanged.
    return undefined;
  }
}

/**
 * One fetch attempt of the Anthropic cache wrapper, recording its outcome on the request's
 * DevTools step when the wrapper knows its route (see recordPromptCacheWire).
 */
/**
 * Whether the runtime monitor observes this response. Only a request Anthropic accepted with
 * cache markers: one that rejected before reaching it (auth refresh, connection error) or that
 * it refused (overloaded, rate limited) neither creates nor breaks a cache entry, so it must
 * not move the baseline or record a break. Nor does a response that arrived after the
 * request's abort fired (a fetch that ignored the cancellation): the turn already finalized
 * that DevTools step as aborted without a wire record, so the replay audit cannot count it,
 * and the monitor must not either.
 */
function isObservableResponse(
  response: Response,
  cacheMarkersInjected: boolean,
  signal: AbortSignal | null | undefined
): boolean {
  return cacheMarkersInjected && response.ok && signal?.aborted !== true;
}

/** Orders observations within one process (see DevToolsPromptCacheWire.observedSeq). */
let promptCacheObservationSeq = 0;

async function fetchRecordingPromptCacheWire(
  baseFetch: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  wire: {
    /** The caller's headers: they still carry the synthetic DevTools step id. */
    stepHeaders: HeadersInit | undefined;
    options: { routeIdentity?: Omit<PromptCacheRouteIdentity, "endpoint"> } | undefined;
    cacheMarkersInjected: boolean;
  }
): Promise<Response> {
  const routeIdentity = wire.options?.routeIdentity;
  if (routeIdentity == null) return baseFetch(input, init);
  const record = (outcome: { dispatched: boolean; observedAt?: string; observedSeq?: number }) =>
    recordPromptCacheWire(wire.stepHeaders, {
      ...routeIdentity,
      // The monitor keys by the request's endpoint too (another base URL, another cache).
      endpoint: requestEndpoint(requestUrlOf(input)),
      cacheMarkersInjected: wire.cacheMarkersInjected,
      ...outcome,
    });
  let response: Response;
  try {
    response = await baseFetch(input, init);
  } catch (error) {
    record({ dispatched: false });
    throw error;
  }
  // Taken when the monitor observes (right after this returns), so the audit measures the
  // cache TTL from the same time.
  record(
    response.ok
      ? {
          dispatched: true,
          observedAt: new Date().toISOString(),
          observedSeq: ++promptCacheObservationSeq,
        }
      : { dispatched: true }
  );
  return response;
}

/**
 * Wrap fetch to normalize Anthropic cache_control directly on the final request body.
 *
 * This keeps routed Anthropic payloads aligned with Xum's manual cache markers
 * and lets a higher-level cacheTtl override win at the last wire-shaping step
 * (see markAnthropicCacheBody).
 */
export function wrapFetchWithAnthropicCacheControl(
  baseFetch: typeof fetch,
  /** A getter is sampled at each request, so a per-agent TTL can change between turns. */
  cacheTtl?: AnthropicCacheTtlSource,
  options?: {
    injectCacheControl?: boolean;
    /**
     * Sees the final JSON body and its request URL once the request was
     * dispatched (prompt-cache prefix detection). Not called when cache
     * markers are stripped: with prompt caching off there is no cache to break.
     */
    observeFinalBody?: (body: Record<string, unknown>, requestUrl: string) => void;
    /**
     * The route identity the prompt-cache monitor keys this wire by. When set, each attempt
     * of a DevTools-tracked request records it with the dispatch outcome on the step, so the
     * replay audit can apply the monitor's rules (see recordPromptCacheWire).
     */
    routeIdentity?: Omit<PromptCacheRouteIdentity, "endpoint">;
  }
): typeof fetch {
  const injectCacheControl = options?.injectCacheControl ?? true;
  const cachingFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    if (init === undefined) {
      return baseFetch(input, init);
    }
    const json = markAnthropicCacheBody(init, injectCacheControl, cacheTtl);
    if (json === undefined) {
      return baseFetch(input, init);
    }
    const newBody = JSON.stringify(json);
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("content-length"); // Body size changed
    // After the body is built: a rejected dispatch must not be re-sent unchanged.
    const response = await fetchRecordingPromptCacheWire(
      baseFetch,
      input,
      { ...init, headers: outHeaders, body: newBody },
      { stepHeaders: init.headers, options, cacheMarkersInjected: injectCacheControl }
    );
    if (isObservableResponse(response, injectCacheControl, init.signal)) {
      try {
        options?.observeFinalBody?.(json, requestUrlOf(input));
      } catch {
        // Observation is diagnostic only and must never affect the request.
      }
    }
    return response;
  };

  return Object.assign(cachingFetch, baseFetch) as typeof fetch;
}

/**
 * Normalize a session key to OpenRouter's 256-char session_id cap. Plain
 * truncation would merge distinct overlong keys that share a prefix (legacy
 * workspace ids are `<project>-<branch>` basenames, so workspaces under one
 * long project name differ only in the tail), so overlong values keep a
 * readable head plus a digest of the full value for uniqueness.
 */
function clampOpenRouterSessionId(sessionId: string): string {
  const MAX_LENGTH = 256;
  if (sessionId.length <= MAX_LENGTH) {
    return sessionId;
  }
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return `${sessionId.slice(0, MAX_LENGTH - digest.length - 1)}-${digest}`;
}

/**
 * Custom adapters pass an explicit empty apiKey so the official SDKs cannot
 * fall back to OPENAI_API_KEY/ANTHROPIC_API_KEY env credentials, but the SDKs
 * then emit an empty auth header ("Authorization: Bearer" / "x-api-key: ").
 * Keyless endpoints and auth proxies can reject a present malformed
 * credential, so strip the empty header before the request leaves.
 */
function wrapFetchStrippingEmptyAuthHeaders(baseFetch: typeof fetch): typeof fetch {
  const wrappedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization");
    if (
      authorization != null &&
      authorization
        .trim()
        .toLowerCase()
        .replace(/^bearer$/, "") === ""
    ) {
      headers.delete("authorization");
    }
    const apiKeyHeader = headers.get("x-api-key");
    if (apiKeyHeader != null && apiKeyHeader.trim() === "") {
      headers.delete("x-api-key");
    }
    return baseFetch(input, { ...init, headers });
  };
  return Object.assign(wrappedFetch, baseFetch) as typeof fetch;
}

function requestUrlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : String(input);
}

/** First 16 hex chars of sha256: tells values apart without revealing them. */
function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** `?sha256:<hash>` for a non-empty query string, else "". */
function hashedQuery(search: string): string {
  return search.length > 0 ? `?sha256:${shortHash(search)}` : "";
}

/**
 * The cache endpoint of a request URL: origin and path, plus a short hash of the query.
 * normalizeAnthropicBaseURL keeps base-URL query parameters, and a proxy can pick an account
 * or cache by them (`?token=...`), so another query is another cache. The query can hold
 * credentials, so only its hash reaches baseline keys, logs and DevTools records.
 */
export function requestEndpoint(requestUrl: string): string {
  try {
    const url = new URL(requestUrl);
    return `${url.origin}${url.pathname}${hashedQuery(url.search)}`;
  } catch {
    return `unparsed:sha256:${shortHash(requestUrl)}`;
  }
}

/** Google Vertex AI: ADC by default, express mode when an API key resolves. */
function createGoogleVertexModelEffect(
  providerConfig: ProviderConfig,
  modelId: string
): Effect.Effect<Result<LanguageModel, SendMessageError>> {
  return Effect.gen(function* () {
    const creds = resolveProviderCredentials("google-vertex", providerConfig);
    if (!creds.isConfigured) {
      return Err({ type: "api_key_not_found", provider: "google-vertex" });
    }
    // google-auth-library parses the key file only at request time, where a
    // missing file, a directory or invalid JSON surfaced as a retried request
    // error whose text echoed the path or the file's first characters. Fail
    // here instead, with a non-retryable configuration error.
    const { keyFilename } = creds;
    if (keyFilename != null && !(yield* Effect.promise(() => isUsableKeyFile(keyFilename)))) {
      return Err({ type: "api_key_not_found", provider: "google-vertex" });
    }
    const { createVertex } = yield* Effect.promise(async () =>
      PROVIDER_REGISTRY["google-vertex"]()
    );
    // Pass only explicit SDK settings: Xum resolved config and env already,
    // so the SDK must not reread env. An empty apiKey keeps ADC selected
    // (the SDK falls back to GOOGLE_VERTEX_API_KEY only when undefined).
    const provider = createVertex({
      apiKey: creds.apiKey ?? "",
      project: creds.project,
      location: creds.location,
      // google-auth-library reads the env key file itself: its ADC lookup also
      // applies GOOGLE_CLOUD_QUOTA_PROJECT, which an explicit keyFilename skips.
      ...(creds.keyFilenameSource === "config" && { googleAuthOptions: { keyFilename } }),
      ...(creds.baseUrl != null && { baseURL: creds.baseUrl }),
      headers: providerConfig.headers,
      fetch: getProviderFetch(providerConfig),
    });
    try {
      return Ok(provider(modelId));
    } catch (error) {
      // The SDK rejects some model IDs synchronously (e.g. tuned endpoints/...
      // models with an express mode API key). That is deterministic for this
      // model string, so report it as a non-retryable model error.
      return Err({ type: "invalid_model_string", message: getErrorMessage(error) });
    }
  });
}

async function isUsableKeyFile(filePath: string): Promise<boolean> {
  let reason: string;
  try {
    // Check the type and size before reading: reading a FIFO blocks until a
    // writer appears, reading a device such as /dev/zero never ends, and a
    // huge file would be read whole.
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      reason = "not a regular file";
    } else if (fileStat.size > MAX_CREDENTIAL_FILE_BYTES) {
      reason = "too large";
    } else {
      const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
      if (!isPlainObject(parsed)) {
        reason = "not a JSON object";
      } else if (typeof parsed.private_key === "string" && !isPrivateKey(parsed.private_key)) {
        // google-auth-library decodes the key only when it signs a token request, and
        // that decoder error ("DECODER routines::unsupported") read as a retryable API error.
        reason = "invalid private key";
      } else {
        return true;
      }
    }
  } catch (error) {
    // Only the failure kind: fs messages carry the path, JSON errors quote the file.
    reason = error instanceof SyntaxError ? "invalid JSON" : "unreadable";
  }
  log.warn("Google Vertex AI service account key file is unusable", { reason });
  return false;
}

function isPrivateKey(pem: string): boolean {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    // Not logged: the caller logs only the failure kind.
    return false;
  }
}

/**
 * Get fetch function for provider - use custom if provided, otherwise unlimited timeout default
 */
function getProviderFetch(providerConfig: ProviderConfig): typeof fetch {
  if (typeof providerConfig.fetch !== "function") {
    return defaultFetchWithUnlimitedTimeout;
  }

  const customFetch = providerConfig.fetch as typeof fetch;

  // Wrap custom fetch to strip the synthetic DevTools correlation header.
  // Without this, x-mux-devtools-step-id can leak to upstream APIs because
  // only defaultFetchWithUnlimitedTimeout strips it natively.
  const wrappedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    // Build merged headers: start from the Request (if any), then overlay init.headers.
    const merged = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        merged.set(key, value);
      }
    }

    captureAndStripDevToolsHeader(merged, await resolveDevToolsCaptureBody(merged, input, init));
    return customFetch(input, { ...init, headers: merged });
  };

  return Object.assign(wrappedFetch, customFetch) as typeof fetch;
}

// ---------------------------------------------------------------------------
// Exported helpers (re-exported from aiService.ts for backward compatibility)
// ---------------------------------------------------------------------------

/**
 * Evaluation calls request reasoning "none", which the Anthropic SDK maps to
 * `thinking: { type: "disabled" }` unless an effort is set. Models that cannot
 * disable thinking reject that with a 400, so default them to low effort, which
 * leaves thinking at the API's adaptive default. A caller-supplied effort wins.
 */
export function withAnthropicEvaluationEffort(
  model: EvaluationModelInstance,
  modelId: string
): EvaluationModelInstance {
  if (!anthropicRejectsDisabledThinking(modelId)) {
    return model;
  }
  // The wrapper hides the SDK adapter's inner model, which evaluate() needs to
  // capture the usage of an answer the adapter rejects (#4728); install it here.
  installInnerBillingCapture(model);
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedQuestionTypes: model.supportedQuestionTypes,
    doDecide: (options) =>
      model.doDecide({
        ...options,
        providerOptions: {
          ...options.providerOptions,
          anthropic: { effort: "low", ...options.providerOptions?.anthropic },
        },
      }),
  };
}

/**
 * Mark a Codex-OAuth-rerouted error response so error consumers (e.g. the
 * Responses base-URL hint) can tell the bytes came from the Codex backend,
 * not the configured base URL. Success responses pass through untouched to
 * keep streaming bodies unwrapped.
 *
 * Exported for testing.
 */
export function markCodexOauthRoutedResponse(response: Response): Response {
  if (response.ok) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set(CODEX_OAUTH_ROUTED_HEADER, "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

import { getErrorMessage } from "@/common/utils/errors";

/**
 * Build app attribution headers used by OpenRouter (and other compatible platforms).
 *
 * Attribution docs:
 * - OpenRouter: https://openrouter.ai/docs/app-attribution
 * - Vercel AI Gateway: https://vercel.com/docs/ai-gateway/app-attribution
 *
 * Exported for testing.
 */
export function buildAppAttributionHeaders(
  existingHeaders: Record<string, string> | undefined
): Record<string, string> {
  // Clone to avoid mutating caller-provided objects.
  const headers: Record<string, string> = existingHeaders ? { ...existingHeaders } : {};

  // Header names are case-insensitive. Preserve user-provided values by never overwriting.
  const existingLowercaseKeys = new Set(Object.keys(headers).map((key) => key.toLowerCase()));

  if (!existingLowercaseKeys.has("http-referer")) {
    headers["HTTP-Referer"] = XUM_APP_ATTRIBUTION_URL;
  }

  if (!existingLowercaseKeys.has("x-title")) {
    headers["X-Title"] = XUM_APP_ATTRIBUTION_TITLE;
  }

  return headers;
}

/**
 * Parse provider and model ID from model string.
 * Handles model IDs with colons (e.g., "ollama:gpt-oss:20b").
 * Only splits on the first colon to support Ollama model naming convention.
 *
 * @param modelString - Model string in format "provider:model-id"
 * @returns Tuple of [providerName, modelId]
 * @example
 * parseModelString("anthropic:claude-opus-4") // ["anthropic", "claude-opus-4"]
 * parseModelString("ollama:gpt-oss:20b") // ["ollama", "gpt-oss:20b"]
 */
export function parseModelString(modelString: string): [string, string] {
  const colonIndex = modelString.indexOf(":");
  const providerName = colonIndex !== -1 ? modelString.slice(0, colonIndex) : modelString;
  const modelId = colonIndex !== -1 ? modelString.slice(colonIndex + 1) : "";
  return [providerName, modelId];
}

/**
 * Classify a Copilot API request as "user" or "agent" initiated by inspecting
 * the last conversational item in the request body. GitHub Copilot bills premium
 * requests only for "user"-initiated calls.
 *
 * Heuristic: if the last chat-completions message or Responses input item is a
 * user turn, treat the request as user-initiated. Assistant continuations, tool
 * calls, tool outputs, and stored item references are agent-initiated.
 */
export function classifyCopilotInitiator(body: string | null | undefined): "user" | "agent" {
  try {
    if (typeof body !== "string") return "user"; // can't parse -> safe default
    const parsed = JSON.parse(body) as { messages?: unknown[]; input?: unknown };
    const messages = parsed.messages;
    if (Array.isArray(messages) && messages.length > 0) {
      const last = messages[messages.length - 1] as { role?: string } | undefined;
      return last?.role === "user" ? "user" : "agent";
    }

    const input = parsed.input;
    if (Array.isArray(input)) {
      for (let index = input.length - 1; index >= 0; index -= 1) {
        const item: unknown = input[index];
        if (typeof item !== "object" || item === null) {
          continue;
        }

        const role = (item as { role?: unknown }).role;
        if (typeof role === "string") {
          if (role === "user") {
            return "user";
          }
          if (role === "assistant") {
            return "agent";
          }
          continue;
        }

        // AI SDK Responses conversion only emits non-role items for assistant or
        // tool-driven state, such as function calls, tool outputs, reasoning, and
        // item references. Treat those as agent-initiated to preserve Copilot billing.
        const type = (item as { type?: unknown }).type;
        if (typeof type === "string") {
          return "agent";
        }
      }
    }

    return "user";
  } catch {
    return "user"; // parse failure -> safe fallback (don't hide usage)
  }
}

const CODEX_ALLOWED_PARAMS = new Set([
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "store",
  "prompt_cache_key",
  "reasoning",
  "service_tier",
  "temperature",
  "top_p",
  "include",
  "text", // structured output via Output.object -> text.format
]);

// ---------------------------------------------------------------------------
// Fetch input helpers
// ---------------------------------------------------------------------------

/**
 * Extract a URL string from the `input` argument of a `fetch`-compatible call.
 * Handles the three shapes AI SDK providers pass through: plain string, `URL`,
 * and `Request`-like objects that expose a `url` property. Returns an empty
 * string when the URL cannot be determined so callers can fall through to
 * normal fetch behavior without throwing.
 */
function getFetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof input === "object" && input !== null && "url" in input) {
    const possibleUrl = (input as { url?: unknown }).url;
    if (typeof possibleUrl === "string") {
      return possibleUrl;
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Content extraction
// ---------------------------------------------------------------------------

/**
 * Extract text from AI SDK message content.
 * Content may be a plain string or a structured array like [{type:"text", text:"..."}].
 */
function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return (content as unknown[])
      .filter(
        (part): part is { type: string; text: string } =>
          typeof part === "object" &&
          part !== null &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string"
      )
      .map((part) => part.text)
      .join("")
      .trim();
  }
  return "";
}

function normalizeCodexOptions(
  json: Record<string, unknown>,
  modelTier: ReturnType<typeof openaiGptTier>
): void {
  // Strip the native pro-mode field before forwarding to the stricter ChatGPT
  // backend. Unknown nested reasoning fields risk a hard 4xx, and falling back
  // to standard mode is safer. Preserve effort/summary.
  if (isRecord(json.reasoning)) {
    delete json.reasoning.mode;
    if (Object.keys(json.reasoning).length === 0) {
      delete json.reasoning;
    }
  }

  // Forward only paid speed tiers that Codex accepts. Standard omits the field.
  if (
    json.service_tier !== "priority" &&
    !(json.service_tier === "ultrafast" && modelTier?.ultrafast === true)
  ) {
    delete json.service_tier;
  }
}

export function normalizeCodexResponsesBody(
  body: string,
  modelTier?: ReturnType<typeof openaiGptTier>
): string {
  const json = JSON.parse(body) as Record<string, unknown>;

  // ChatGPT's Codex endpoint is stricter than the public OpenAI Responses API
  // and currently rejects the `truncation` field entirely.
  delete json.truncation;

  normalizeCodexOptions(json, modelTier);

  // Codex-compatible Responses requests must disable storage and strip unsupported params.
  json.store = false;

  for (const key of Object.keys(json)) {
    if (!CODEX_ALLOWED_PARAMS.has(key)) {
      delete json[key];
    }
  }

  // item_reference entries depend on stored state lookups, which fail with store=false.
  if (Array.isArray(json.input)) {
    json.input = (json.input as Array<Record<string, unknown>>).filter(
      (item) => !(item && typeof item === "object" && item.type === "item_reference")
    );
  }

  const existingInstructions =
    typeof json.instructions === "string" ? json.instructions.trim() : "";
  if (existingInstructions.length === 0) {
    const derivedParts: string[] = [];
    const keptInput: unknown[] = [];

    const responseInput = json.input;
    if (Array.isArray(responseInput)) {
      for (const item of responseInput as unknown[]) {
        if (!item || typeof item !== "object") {
          keptInput.push(item);
          continue;
        }

        const role = (item as { role?: unknown }).role;
        if (role !== "system" && role !== "developer") {
          keptInput.push(item);
          continue;
        }

        const content = (item as { content?: unknown }).content;
        const text = extractTextContent(content);
        if (text.length > 0) {
          derivedParts.push(text);
        }
      }

      json.input = keptInput;
    }

    const joined = derivedParts.join("\n\n").trim();
    json.instructions = joined.length > 0 ? joined : "You are a helpful assistant.";
  }

  return JSON.stringify(json);
}

function getConfiguredProviderModelIds(providerConfig: ProviderConfig | undefined): string[] {
  const models = providerConfig?.models;
  if (!Array.isArray(models)) {
    return [];
  }

  return models.flatMap((entry) => {
    const modelId = maybeGetProviderModelEntryId(entry);
    return modelId == null ? [] : [modelId];
  });
}

function formatCustomProviderRequirementError(
  provider: string,
  error: ProviderRequirementError
): SendMessageError {
  switch (error.code) {
    case "missing_base_url":
      return {
        type: "unknown",
        raw: `Custom provider ${provider} requires baseUrl.`,
      };
    case "api_key_file_unreadable": {
      const reason =
        error.reason === "missing"
          ? "the file does not exist"
          : error.reason === "not_file"
            ? "the path is not a regular file"
            : error.reason === "too_large"
              ? "the file is too large"
              : error.reason === "empty"
                ? "the file is empty"
                : "the file could not be read";
      return {
        type: "unknown",
        raw: `Failed to read API key file for ${provider} at ${error.path}: ${reason}.`,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// ProviderModelFactory
// ---------------------------------------------------------------------------

/**
 * OAuth services are wired after construction (they depend on services built
 * later), so the factory reads them from this shared bindings object at use
 * time instead of capturing instances up front.
 */
export interface OauthServiceBindings {
  codexOauthService?: CodexOauthService;
  coderOauthService?: CoderOauthService;
  /** Prompt-cache keep-warm, wired after construction like the OAuth services. */
  promptCacheKeepWarm?: PromptCacheKeepWarm;
}

/** The TTL an Anthropic wire's markers carry when the request leaves (5m unless one is set). */
function wireCacheTtl(source: AnthropicCacheTtlSource): AnthropicCacheTtl {
  // mutation-equivalent: a TTL is "5m", "1h" or nullish, so ?? and || agree
  return (typeof source === "function" ? source() : source) ?? "5m";
}

/** Success payload of {@link ProviderModelFactory.resolveAndCreateModel}. */
export interface ResolveAndCreateModelResult {
  model: LanguageModel;
  /** Model string after routing (direct provider or gateway provider prefix). */
  effectiveModelString: string;
  /** Model string with gateway prefix stripped (canonical provider:model). */
  canonicalModelString: string;
  /** Provider name from the canonical model string. */
  canonicalProviderName: string;
  /** Model ID from the canonical model string. */
  canonicalModelId: string;
  /**
   * Provider whose WIRE format the request actually speaks. Differs from
   * canonicalProviderName only for gateway-scoped Coder strings
   * (coder:<instance>/<model>), where the wire is derived from the
   * instance's type. Drives message preparation (Anthropic reasoning
   * transforms, PDF-filename sanitization) and providerOptions namespace
   * selection; canonicalProviderName remains the config identity for
   * providers.jsonc lookups.
   */
  wireProviderName: string;
  /**
   * Coder gateway wire snapshot (instance origin/type + gateway-local
   * model ID), resolved from the SAME providers-config read that
   * produced wireProviderName. Present only when the effective route
   * goes through the Coder gateway. Callers assembling tools/options
   * for this request MUST consume this snapshot instead of re-reading
   * the providers config: an authoritative catalog refresh can change
   * the instance's type mid-request, and a fresh read would assemble
   * another wire's tools/options for the already-created SDK model.
   */
  coderWire?: { origin: "anthropic" | "openai"; modelId: string; providerType: string };
  /**
   * The Coder instance addressed by a raw coder: selection, resolved
   * from the SAME providers-config read — present even when routing
   * fell away from the gateway (unlike coderWire). Callers that pin a
   * request providers-config snapshot must pin THIS identity so
   * builders resolving the raw model string cannot see a concurrently
   * retagged instance type diverging from the created fallback model.
   */
  coderSelectedInstance?: { name: string; type: string };
  /** Route provider chosen by backend routing (direct provider or gateway). */
  routeProvider?: ProviderName;
}

/** Creation-time request receipt; routing and wire data must not be reconstructed after awaits. */
export interface PinnedModelOptions extends Pick<
  ResolveAndCreateModelResult,
  "model" | "effectiveModelString" | "wireProviderName"
> {
  metadataModel: string;
  optionsModelString: string;
  optionsProvidersConfig: ProvidersConfigMap;
  optionsMuxProviderOptions: MuxProviderOptions;
  optionsRouteProvider?: ProviderName;
}

/**
 * Creation-time receipt of an evaluation model for the workflow `evaluate()`
 * primitive. `configFingerprint` is the non-secret endpoint identity (provider,
 * base URL, wire provider, effective model) so a later re-resolution can detect
 * a changed endpoint without persisting keys or headers.
 */
export interface PinnedEvaluationModel {
  model: EvaluationModelInstance;
  modelString: string;
  effectiveModelString: string;
  wireProviderName: EvaluationProviderName;
  metadataModel: string;
  routeKind: "direct";
  configFingerprint: string;
}

/**
 * Typed rejection of `createEvaluationModel`. Identifier fields only (no free
 * text): `routeKind` names the unsupported route class, `providerName` the
 * built-in provider (or the evaluation-only `typesafe` key) involved.
 */
export interface EvaluationResolveError {
  reason: "unsupported-provider" | "unsupported-route" | "unauthorized" | "unknown-model";
  routeKind?: "gateway" | "local" | "custom" | "codex-oauth";
  providerName?: ProviderName | EvaluationProviderName;
}

interface CreateModelOptions {
  agentInitiated?: boolean;
  workspaceId?: string;
  routeContext?: RouteContext;
  /** Chat-local override, sampled at the next model call without changing other chats or routing. */
  getServiceTierOverride?: () => ServiceTier | undefined;
  /**
   * Never send Anthropic `speed: "fast"` (neither the chat's pick nor the provider preference).
   * Refusal-fallback hops set it: the pick was made for the refused model, Fast mode is limited
   * to some Anthropic models (Opus 5 needs a waitlist) and the API rejects it elsewhere.
   */
  withoutAnthropicFastMode?: boolean;
  /**
   * The running agent's Anthropic prompt-cache TTL, sampled at each request on Anthropic wires.
   * It wins over the global and request-level TTLs; undefined keeps them.
   */
  getAnthropicCacheTtlOverride?: () => AnthropicCacheTtl | undefined;
  /** Chat turns only: enables prompt-cache prefix-break detection on Anthropic wires. */
  promptCacheScope?: PromptCacheTurnScope;
  /**
   * Providers-config snapshot to create the model from. Passed by
   * resolveAndCreateModel so routing, the returned coderWire snapshot,
   * and SDK model creation all read ONE config: another Xum process can
   * rewrite providers.jsonc between those steps (e.g. an authoritative
   * catalog refresh changing an instance's type), and a fresh reload
   * here would create a model on the new wire while the caller
   * assembles tools/options for the old one. Direct createModel callers
   * omit it and keep loading the current config.
   */
  providersConfig?: ProvidersConfig;
}

/**
 * Factory responsible for creating AI SDK LanguageModel instances from model strings.
 *
 * Extracted from AIService to isolate provider/model construction logic from the
 * streaming and orchestration concerns that AIService owns.
 *
 * Model-creation internals are Effect-native: the `createModel` /
 * `resolveAndCreateModel` pipelines are `Effect.gen` programs that compose via
 * `yield*`, and the public Promise methods are thin `Effect.runPromise`
 * facades so pre-Effect callers (AIService, TurnRequestBuilder, tests) keep
 * working unchanged. The wire `Result<_, SendMessageError>` union stays in the
 * success channel — callers branch on `success` / `error.type`, never on
 * thrown error identity — so there are no typed failure tags here. The old
 * whole-pipeline try/catch is a single `Effect.catchDefect` fold producing the
 * same `{ type: "unknown" }` wire error from `getErrorMessage`, covering both
 * synchronous throws and rejected provider-module imports exactly like the
 * pre-Effect catch did.
 *
 * Deliberately NOT converted:
 * - Synchronous read/plumbing paths (`resolveEffectiveModelString`,
 *   `resolveGatewayModelString`, `resolveModelRoute`, credential resolution
 *   via `resolveProviderCredentials`): they compose no async work, so an
 *   Effect conversion would add fiber overhead without composition benefit.
 * - Per-request fetch wrappers and doStream/doGenerate wrappers (Codex/Coder
 *   OAuth token refresh via `getValidAuth()`, Copilot billing
 *   classification): these are
 *   AI SDK-owned async callbacks executed on every network request after
 *   model creation, not service pipelines — converting them would embed a
 *   `runPromise` boundary per request with no error-typing win.
 */
export class ProviderModelFactory {
  private readonly config: Config;
  private readonly providerService: ProviderService;
  private readonly devToolsService?: DevToolsService;
  private readonly oauthServices?: OauthServiceBindings;
  private readonly providersConfigStore: ProvidersConfigStore;
  private readonly promptCachePrefixMonitor = new PromptCachePrefixMonitor();

  constructor(
    config: Config,
    providerService: ProviderService,
    oauthServices?: OauthServiceBindings,
    devToolsService?: DevToolsService,
    providersConfigStore?: ProvidersConfigStore
  ) {
    this.config = config;
    this.providerService = providerService;
    this.oauthServices = oauthServices;
    this.devToolsService = devToolsService;
    this.providersConfigStore = providersConfigStore ?? new ProvidersConfigStore(config.rootDir);
  }

  /**
   * A chat turn's prompt-cache scope (see PromptCachePrefixMonitor.createTurnScope). A
   * compaction also drops the workspace's keep-warm prefix: the summary replaces it.
   */
  createPromptCacheTurnScope(
    workspaceId: string,
    recorder: TimelineRecorder
  ): PromptCacheTurnScope {
    return this.promptCachePrefixMonitor.createTurnScope(workspaceId, recorder, () =>
      this.oauthServices?.promptCacheKeepWarm?.forget(workspaceId)
    );
  }

  /**
   * The inner fetch of an Anthropic chat wire, with its requests captured for prompt-cache
   * keep-warm while the model's providers config has it on (`keepWarmOn`): chat turns only (a
   * prompt-cache scope), with cache markers, on a model Xum can price (the spend cap needs
   * prices). A refresh goes through the same fetch, so a route that sets fresh auth per call
   * (Coder) sets it on refreshes too, and it moves the prefix monitor's baseline to its start.
   */
  private keepWarmFetch(
    baseFetch: typeof fetch,
    opts: CreateModelOptions | undefined,
    identity: Omit<PromptCacheRouteIdentity, "endpoint">,
    cacheTtl: AnthropicCacheTtlSource,
    injectCacheControl: boolean,
    keepWarmOn: boolean
  ): typeof fetch {
    const keepWarm = this.oauthServices?.promptCacheKeepWarm;
    const scope = opts?.promptCacheScope;
    if (
      keepWarm == null ||
      scope == null ||
      !injectCacheControl ||
      !keepWarmOn ||
      !canPricePromptCache(identity.modelString)
    ) {
      return baseFetch;
    }
    return keepWarm.wrapFetch(baseFetch, {
      workspaceId: scope.workspaceId,
      route: identity.route,
      modelString: identity.modelString,
      scope,
      ttl: () => wireCacheTtl(cacheTtl),
      refreshFetch: this.refreshFetch(baseFetch, scope.workspaceId, identity),
    });
  }

  /** The wire's fetch for refreshes: an accepted one moves the monitor's baseline to its start. */
  private refreshFetch(
    baseFetch: typeof fetch,
    workspaceId: string,
    identity: Omit<PromptCacheRouteIdentity, "endpoint">
  ): typeof fetch {
    const monitor = this.promptCachePrefixMonitor;
    const refreshFn = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ): Promise<Response> => {
      const startedAt = Date.now();
      const response = await baseFetch(input, init);
      if (response.ok) {
        monitor.refreshed(
          workspaceId,
          { ...identity, endpoint: requestEndpoint(requestUrlOf(input)) },
          startedAt
        );
      }
      return response;
    };
    return Object.assign(refreshFn, baseFetch) as typeof fetch;
  }

  /**
   * Final-body observer for an Anthropic wire, or undefined for requests outside a chat turn.
   * The request's endpoint joins the route identity: a changed base URL reaches another cache
   * (another proxy or account), so its first request must not compare with the old baseline.
   */
  private promptCacheObserver(
    opts: CreateModelOptions | undefined,
    identity: Omit<PromptCacheRouteIdentity, "endpoint">
  ): ((body: Record<string, unknown>, requestUrl: string) => void) | undefined {
    const scope = opts?.promptCacheScope;
    if (scope == null) {
      return undefined;
    }
    return (body, requestUrl) =>
      this.promptCachePrefixMonitor.observe(
        scope,
        { ...identity, endpoint: requestEndpoint(requestUrl) },
        body
      );
  }

  private isProviderAvailableForRouting(
    provider: ProviderName,
    providersConfig: ProvidersConfig
  ): boolean {
    const providerConfig = providersConfig[provider] ?? {};
    const credentials = resolveProviderCredentials(provider, providerConfig);

    // OpenAI Codex OAuth is a valid credential path even without an API key;
    // routing should treat it as available so direct OpenAI routes are honored.
    const hasCodexOauth =
      provider === "openai" &&
      parseCodexOauthAuth((providerConfig as { codexOauth?: unknown }).codexOauth) !== null;

    if (!credentials.isConfigured && !hasCodexOauth) {
      return false;
    }

    // Route resolution must honor the shared provider-level enabled=false switch.
    return !isProviderDisabledInConfig(providerConfig as { enabled?: unknown });
  }

  /**
   * Create an AI SDK model from a model string (e.g., "anthropic:claude-opus-4-1")
   *
   * IMPORTANT: We ONLY use providers.jsonc as the single source of truth for provider configuration.
   * We DO NOT use environment variables or default constructors that might read them.
   * This ensures consistent, predictable configuration management.
   *
   * Provider configuration from providers.jsonc is passed verbatim to the provider
   * constructor, ensuring automatic parity with Vercel AI SDK - any configuration options
   * supported by the provider will work without modification.
   */
  createModel(
    modelString: string,
    muxProviderOptions?: MuxProviderOptions,
    opts?: CreateModelOptions
  ): Promise<Result<LanguageModel, SendMessageError>> {
    return Effect.runPromise(this.createModelEffect(modelString, muxProviderOptions, opts));
  }

  private createModelEffect(
    modelString: string,
    muxProviderOptions?: MuxProviderOptions,
    opts?: CreateModelOptions
  ): Effect.Effect<Result<LanguageModel, SendMessageError>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    return Effect.gen(function* () {
      // Perf harness replay mode (XUM_REPLAY_TAPES): no provider call, by construction. Every
      // chat, status, title, compaction, refine and memory model is created
      // through here, so no per-service gate is needed.
      if (isSessionTapeReplayMode()) {
        return Err<SendMessageError>({
          type: "session_tape_replay",
          message: SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE,
        });
      }
      // Mock AI mode (XUM_MOCK_AI, #5604): the same choke point keeps background features
      // from reaching a real provider while chat turns are mocked.
      if (isMockAiMode()) {
        return Err<SendMessageError>({ type: "unknown", raw: MOCK_AI_MODEL_REFUSED_MESSAGE });
      }
      const result = yield* self.createModelCoreEffect(modelString, muxProviderOptions, opts);
      if (!result.success) {
        return result;
      }

      if (typeof result.data === "string") {
        return result;
      }
      const coreModel = result.data;

      // Innermost wrapper for EVERY object model: reject over-deep tool-call input
      // before the SDK parses it (see createToolInputDepthGuardMiddleware).
      // wrapLanguageModel adapts v2/v3 models through the SDK's own
      // asLanguageModelV4, exactly as streamText/generateText do before consuming
      // them, so CopilotResponses (v2) and any v3 provider are guarded too — an
      // early return for non-v4 models here left them unguarded. DevTools wraps
      // outside so it records what the SDK actually saw.
      let model: LanguageModel = wrapLanguageModel({
        model: coreModel,
        middleware: [createToolSchemaCompactionMiddleware(), createToolInputDepthGuardMiddleware()],
      });
      moveLanguageModelCleanup(coreModel, model);

      // Preserve DevTools' existing v4-only scope using the core model's version:
      // the depth-guard wrapper above always reports v4.
      // (turnRequestBuilder queues run metadata by the returned version; an entry
      // nothing consumes is keyed per request and cleared by that request.)
      const workspaceId = opts?.workspaceId;
      const devToolsService = self.devToolsService;
      if (
        coreModel.specificationVersion === "v4" &&
        workspaceId != null &&
        devToolsService?.enabled
      ) {
        const innerModel = model;
        model = wrapLanguageModel({
          model,
          middleware: createDevToolsMiddleware(workspaceId, devToolsService),
        });
        moveLanguageModelCleanup(innerModel, model);
      }

      return Ok(model);
    });
  }

  private createModelCoreEffect(
    modelString: string,
    muxProviderOptions?: MuxProviderOptions,
    opts?: CreateModelOptions
  ): Effect.Effect<Result<LanguageModel, SendMessageError>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    let serviceTierDefault:
      | {
          namespace: string;
          option: string;
          value?: ServiceTier;
          liveOverrides?: () => Record<string, ServiceTier | undefined>;
        }
      | undefined;
    let anthropicFastMode: ReturnType<typeof resolveAnthropicFastMode>;
    // The explicit annotation restores the contextual typing the old async
    // signature provided, so the wire-error literals below stay narrowed.
    const pipeline: Effect.Effect<Result<LanguageModel, SendMessageError>> = Effect.gen(
      function* () {
        // Route resolution is centralized here so every caller gets identical,
        // provider-agnostic dispatch behavior. resolveGatewayModelString is idempotent,
        // so already-routed strings pass through unchanged.
        modelString = self.resolveEffectiveModelString(
          modelString,
          opts?.routeContext,
          opts?.providersConfig
        );

        // Parse model string (format: "provider:model-id")
        const [providerName, modelId] = parseModelString(modelString);

        if (!providerName || !modelId) {
          return Err({
            type: "invalid_model_string",
            message: `Invalid model string format: "${modelString}". Expected "provider:model-id"`,
          });
        }

        // Load providers configuration - the ONLY source of truth. A caller's
        // snapshot (resolveAndCreateModel) wins so the created model matches
        // the wire/route identity that snapshot produced (see createModel).
        const providersConfig =
          opts?.providersConfig ?? self.providersConfigStore.loadProvidersConfig() ?? {};
        const providerConfigEntry = providersConfig[providerName];
        const providerIsBuiltIn = isBuiltInProvider(providerName);
        const customProviderType = isCustomProviderConfig(providerConfigEntry)
          ? providerConfigEntry.providerType
          : null;
        const providerIsCustom = customProviderType !== null;

        // Check if provider is supported. Explicit custom provider config wins
        // even if a future release adds a built-in provider with the same id.
        if (!providerIsCustom && providerIsBuiltIn) {
          if (!Object.hasOwn(PROVIDER_REGISTRY, providerName)) {
            return Err({
              type: "provider_not_supported",
              provider: providerName,
            });
          }
        } else if (!providerIsCustom) {
          return Err({
            type: "provider_not_supported",
            provider: providerName,
          });
        }

        // Backend config is authoritative for Anthropic prompt cache TTL on any
        // Anthropic-routed model (direct Anthropic, openrouter:anthropic/*). We
        // still allow request-level values when config is unset for backward
        // compatibility with older clients.
        const configAnthropicCacheTtl = parseAnthropicCacheTtl(providersConfig.anthropic?.cacheTtl);
        // Coder gateway instances classify by their resolved WIRE type, not the
        // route name: a custom-named Anthropic instance (coder:prod-anthropic/x)
        // is an Anthropic request that must honor the backend's authoritative
        // disableBetaFeatures/cacheTtl, while a cross-typed canonical name
        // (coder:anthropic/x fronting an OpenAI-compatible upstream) must not.
        const isCoderGatewayModel =
          providerName === "coder" && !isCustomProviderConfig(providersConfig.coder);
        const coderWire = isCoderGatewayModel
          ? resolveCoderWireCanonicalModel(
              modelId,
              providersConfig.coder as
                | { discoveredProviders?: unknown; additionalProviders?: unknown }
                | undefined
            )
          : null;
        const isAnthropicRoutedModel = isCoderGatewayModel
          ? coderWire?.origin === "anthropic"
          : customProviderType === "anthropic-messages" ||
            providerName === "anthropic" ||
            modelId.startsWith("anthropic/");

        // Anthropic-specific: merge global disableBetaFeatures into muxProviderOptions.
        const configDisableBeta = providersConfig.anthropic?.disableBetaFeatures;
        if (isAnthropicRoutedModel && configDisableBeta === true) {
          muxProviderOptions ??= {};
          muxProviderOptions.anthropic = {
            ...(muxProviderOptions.anthropic ?? {}),
            disableBetaFeatures: muxProviderOptions.anthropic?.disableBetaFeatures ?? true,
          };
        }

        if (isAnthropicRoutedModel && configAnthropicCacheTtl && muxProviderOptions) {
          muxProviderOptions.anthropic = {
            ...(muxProviderOptions.anthropic ?? {}),
            cacheTtl: configAnthropicCacheTtl,
          };
        }
        const effectiveAnthropicCacheTtl = wireAnthropicCacheTtl(
          muxProviderOptions?.anthropic?.cacheTtl ?? configAnthropicCacheTtl,
          opts
        );
        // Like cacheTtl, the anthropic entry's keep-warm setting governs every Anthropic route.
        const promptCacheKeepWarmOn = isPromptCacheKeepWarmOn(providersConfig);

        // Capture the chat's speed before non-OpenAI routes strip the OpenAI tier below.
        const chatServiceTier = readChatServiceTier(
          muxProviderOptions,
          opts?.getServiceTierOverride
        );

        // Fast is one OpenAI preference across direct and forwarding gateways.
        // Resolve it after routing, from the model's config snapshot, so pinned
        // requests cannot change tier midway through creation or on fallback.
        const serviceTier = ServiceTierSchema.safeParse(
          muxProviderOptions?.openai?.serviceTier ?? providersConfig.openai?.serviceTier
        );
        const serviceTierProvidersConfig = self.providerService.getConfig(providersConfig);
        const serviceTierRouteOptions = {
          providersConfig: serviceTierProvidersConfig,
          openaiWireFormat: muxProviderOptions?.openai?.wireFormat,
        };
        const serviceTierAvailable = openaiServiceTierAvailable(
          modelString,
          serviceTierRouteOptions
        );
        if (
          serviceTier.success &&
          serviceTierAvailable &&
          // Ultrafast (and Flex on GPT-6.2 and GPT-6.3 Astra) is model-gated: drop it
          // rather than send a tier the model rejects.
          openaiModelSupportsServiceTier(modelString, serviceTier.data, serviceTierRouteOptions)
        ) {
          serviceTierDefault = {
            namespace: "openai",
            option: "serviceTier",
            value: serviceTier.data,
          };
          muxProviderOptions ??= {};
          muxProviderOptions.openai = {
            ...muxProviderOptions.openai,
            serviceTier: serviceTier.data,
          };
        } else if (muxProviderOptions?.openai) {
          delete muxProviderOptions.openai.serviceTier;
        }

        if (serviceTierAvailable && opts?.getServiceTierOverride) {
          // The API can change tier between calls, not inside an in-flight response.
          // Read only this turn's override; global preference edits must not affect
          // another ongoing chat. Keep capabilities pinned to this model's route.
          serviceTierDefault ??= { namespace: "openai", option: "serviceTier" };
          const tierOptions = serviceTierDefault;
          tierOptions.liveOverrides = () => {
            const tier = opts.getServiceTierOverride?.();
            if (tier == null) return {};
            return {
              [tierOptions.option]: openaiModelSupportsServiceTier(
                modelString,
                tier,
                serviceTierRouteOptions
              )
                ? tier
                : undefined,
            };
          };
        }

        // Anthropic Fast mode goes on every route this factory builds with @ai-sdk/anthropic,
        // whatever endpoint it reaches: the endpoint answers for itself (anthropicFastMode.ts).
        // Pin it at creation like the OpenAI tier so fallbacks and headless callers cannot
        // drift. Other wires never carry `speed`.
        const anthropicFastModeSupported =
          buildsWithAnthropicSdk({
            isCoderGatewayModel,
            coderWire,
            customProviderType,
            providerName,
          }) &&
          muxProviderOptions?.anthropic?.disableBetaFeatures !== true &&
          anthropicFastModeAvailable(modelString, {
            providersConfig: self.providerService.getConfig(providersConfig),
          });
        anthropicFastMode = anthropicFastModeSupported
          ? resolveAnthropicFastMode(chatServiceTier, opts)
          : undefined;

        // OpenAI-specific: merge global store setting into muxProviderOptions.
        // Coder instances classify by the instance's exact TYPE ("openai" =
        // the real OpenAI Responses upstream, where ZDR store applies): a
        // custom-named openai instance must honor providers.openai.store,
        // while a cross-typed openai-named instance must not.
        const isOpenAIRoutedModel = isCoderGatewayModel
          ? coderWire?.providerType === "openai"
          : customProviderType === "openai-responses" ||
            providerName === "openai" ||
            modelId.startsWith("openai/");
        const configOpenAIStore = providersConfig.openai?.store;
        if (isOpenAIRoutedModel && typeof configOpenAIStore === "boolean") {
          muxProviderOptions ??= {};
          muxProviderOptions.openai = {
            ...(muxProviderOptions.openai ?? {}),
            store: muxProviderOptions.openai?.store ?? configOpenAIStore,
          };
        }

        let providerConfig = providersConfig[providerName] ?? {};

        // Providers can be disabled in providers.jsonc without deleting credentials.
        if (isProviderDisabledInConfig(providerConfig as { enabled?: unknown })) {
          return Err({ type: "provider_disabled", provider: providerName });
        }

        // Map baseUrl to baseURL if present (SDK expects baseURL)
        const { baseUrl, ...configWithoutBaseUrl } = providerConfig;
        providerConfig = baseUrl
          ? { ...configWithoutBaseUrl, baseURL: baseUrl }
          : configWithoutBaseUrl;

        // Inject app attribution headers (used by OpenRouter and other compatible platforms).
        // We never overwrite user-provided values (case-insensitive header matching).
        providerConfig = {
          ...providerConfig,
          headers: buildAppAttributionHeaders(providerConfig.headers),
        };

        if (customProviderType) {
          const credentials = resolveCustomProviderCredentials(providerName, providerConfig);
          if (!credentials.ok) {
            return Err(formatCustomProviderRequirementError(providerName, credentials.error));
          }

          const providerFetch = getProviderFetch(providerConfig);
          const muxAttributionHeaders = buildAppAttributionHeaders(providerConfig.headers);
          // Custom adapters must not fall back to official-provider environment keys.
          const isolatedApiKey = credentials.apiKey ?? "";
          const customAdapterFetch =
            credentials.apiKey == null
              ? wrapFetchStrippingEmptyAuthHeaders(providerFetch)
              : providerFetch;

          switch (customProviderType) {
            case "openai-compatible": {
              // Pass only explicit OpenAI-compatible SDK settings so Xum-only config
              // fields such as models, enabled, and providerType never reach the SDK.
              const provider = createOpenAICompatible({
                name: providerName,
                baseURL: normalizeOpenAICompatibleBaseURL(credentials.baseURL),
                ...(credentials.apiKey != null ? { apiKey: credentials.apiKey } : {}),
                headers: { ...muxAttributionHeaders },
                fetch: providerFetch,
              });
              // These endpoints include old Ollama's /v1 (see withToolTypeArraysAsAnyOf).
              return Ok(withToolTypeArraysAsAnyOf(provider(modelId)));
            }
            case "openai-responses": {
              const { createOpenAI } = yield* Effect.promise(async () =>
                PROVIDER_REGISTRY.openai()
              );
              const createCustomModel = (fetch: typeof customAdapterFetch) => {
                const provider = createOpenAI({
                  baseURL: normalizeOpenAICompatibleBaseURL(credentials.baseURL),
                  apiKey: isolatedApiKey,
                  headers: { ...muxAttributionHeaders },
                  fetch,
                });
                return provider.responses(modelId);
              };
              return Ok(
                createOpenAIModelWithPreservedOptions(createCustomModel, customAdapterFetch, {
                  serviceTierAvailable,
                  wireModelId: modelId,
                })
              );
            }
            case "anthropic-messages": {
              const { createAnthropic } = yield* Effect.promise(async () =>
                PROVIDER_REGISTRY.anthropic()
              );
              // Honor beta disablement like the built-in Anthropic path: strict
              // ZDR proxies reject cache_control when beta features are off.
              const disableBeta = muxProviderOptions?.anthropic?.disableBetaFeatures === true;
              const customRoute = { route: `custom:${providerName}`, modelString };
              const provider = createAnthropic({
                baseURL: normalizeAnthropicBaseURL(credentials.baseURL),
                apiKey: isolatedApiKey,
                headers: { ...muxAttributionHeaders },
                fetch: wrapFetchWithAnthropicCacheControl(
                  self.keepWarmFetch(
                    customAdapterFetch,
                    opts,
                    customRoute,
                    effectiveAnthropicCacheTtl,
                    !disableBeta,
                    promptCacheKeepWarmOn
                  ),
                  effectiveAnthropicCacheTtl,
                  {
                    injectCacheControl: !disableBeta,
                    observeFinalBody: self.promptCacheObserver(opts, customRoute),
                    routeIdentity: customRoute,
                  }
                ),
              });
              return Ok(provider(modelId));
            }
          }
        }

        // Handle Anthropic provider
        // (mirrored by the Anthropic branch of createEvaluationModelEffect —
        // keep credential/base-URL handling in sync)
        if (providerName === "anthropic") {
          // Resolve credentials from config + env (single source of truth)
          const creds = resolveProviderCredentials("anthropic", providerConfig);
          if (!creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }

          // Build config with resolved credentials
          const configWithApiKey = creds.apiKey
            ? { ...providerConfig, apiKey: creds.apiKey }
            : providerConfig;

          // Normalize base URL to ensure /v1 suffix (SDK expects it)
          const effectiveBaseURL = configWithApiKey.baseURL ?? creds.baseUrl?.trim();
          const normalizedConfig = effectiveBaseURL
            ? { ...configWithApiKey, baseURL: normalizeAnthropicBaseURL(effectiveBaseURL) }
            : configWithApiKey;

          // 1M context beta header is injected per-request via buildRequestHeaders() →
          // streamText({ headers }), not at provider creation time. This avoids duplicating
          // header logic across direct and gateway handlers.

          // Lazy-load Anthropic provider to reduce startup time
          const { createAnthropic } = yield* Effect.promise(async () =>
            PROVIDER_REGISTRY.anthropic()
          );
          // Wrap fetch to normalize cache_control on the final Anthropic payload.
          // Use getProviderFetch to preserve any user-configured custom fetch (e.g., proxies)
          const baseFetch = getProviderFetch(providerConfig);
          const disableBeta = muxProviderOptions?.anthropic?.disableBetaFeatures === true;
          const anthropicRoute = { route: "anthropic", modelString };
          // Wrap for cache_control normalization; skip injection when beta features are off.
          const fetchWithCacheControl = wrapFetchWithAnthropicCacheControl(
            self.keepWarmFetch(
              baseFetch,
              opts,
              anthropicRoute,
              effectiveAnthropicCacheTtl,
              !disableBeta,
              promptCacheKeepWarmOn
            ),
            effectiveAnthropicCacheTtl,
            {
              injectCacheControl: !disableBeta,
              observeFinalBody: self.promptCacheObserver(opts, anthropicRoute),
              routeIdentity: anthropicRoute,
            }
          );
          const providerFetch = fetchWithCacheControl;
          const provider = createAnthropic({
            ...normalizedConfig,
            fetch: providerFetch,
          });
          return Ok(provider(modelId));
        }

        // Handle OpenAI provider (using Responses API)
        // (the API-key path and the Codex OAuth decision are mirrored by the
        // OpenAI branch of createEvaluationModelEffect — keep them in sync)
        if (providerName === "openai") {
          const fullModelId = `${providerName}:${modelId}`;

          const codexOauthAllowed = isCodexOauthAllowedModel(fullModelId, providersConfig);
          const storedCodexOauth = parseCodexOauthAuth(
            (providerConfig as { codexOauth?: unknown }).codexOauth
          );

          // Resolve credentials from config + env so we can decide whether to
          // route through Codex OAuth or fall back to API key auth.
          const creds = resolveProviderCredentials("openai", providerConfig);

          const codexOauthDefaultAuthRaw = (providerConfig as { codexOauthDefaultAuth?: unknown })
            .codexOauthDefaultAuth;
          const codexOauthDefaultAuth = codexOauthDefaultAuthRaw === "apiKey" ? "apiKey" : "oauth";

          // Codex OAuth only serves the Responses API. Resolve the wire format
          // before choosing credentials so Chat Completions falls back to the API
          // key instead of sending the "codex-oauth" placeholder to api.openai.com.
          const earlyWireFormat =
            (providerConfig.wireFormat as string | undefined) ??
            muxProviderOptions?.openai?.wireFormat;

          // Codex OAuth routing:
          // - Chat Completions never routes through OAuth when an API key exists.
          // - If OAuth is not connected, fall back to API key (if available).
          // - Allowed models route through OAuth only when:
          //   - no API key is configured, OR
          //   - the user prefers OAuth when both are set.
          const shouldRouteThroughCodexOauth = (() => {
            if (!codexOauthAllowed || !storedCodexOauth) {
              return false;
            }

            if (earlyWireFormat === "chatCompletions" && creds.isConfigured) {
              return false;
            }

            if (!creds.isConfigured) {
              return true;
            }

            return codexOauthDefaultAuth === "oauth";
          })();

          // OAuth requests use a placeholder key and override auth headers in fetch().
          const resolvedApiKey = shouldRouteThroughCodexOauth ? undefined : creds.apiKey;

          if (!shouldRouteThroughCodexOauth && !creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }

          // Chat Completions with OAuth only (no API key to fall back to): block
          // early with a clear error instead of sending the placeholder key.
          if (shouldRouteThroughCodexOauth && earlyWireFormat === "chatCompletions") {
            return Err({ type: "api_key_not_found", provider: providerName });
          }

          // Origin-only custom base URLs get /v1 appended (same rule and
          // trailing-slash opt-out as custom openai-compatible providers) so both
          // wire formats produce /v1/... endpoint paths instead of always failing.
          const effectiveOpenAIBaseURL =
            (typeof providerConfig.baseURL === "string" ? providerConfig.baseURL : undefined) ??
            creds.baseUrl;

          // Merge resolved credentials into config
          const configWithCreds = {
            ...providerConfig,
            // When using Codex OAuth, we overwrite auth headers in fetch(), so the OpenAI API key
            // isn't required. Still pass a placeholder to ensure the SDK never reads env vars.
            apiKey: shouldRouteThroughCodexOauth ? "codex-oauth" : resolvedApiKey,
            ...(effectiveOpenAIBaseURL && {
              baseURL: normalizeOpenAICompatibleBaseURL(effectiveOpenAIBaseURL),
            }),
            ...(creds.organization && { organization: creds.organization }),
          };

          // The stored direct wire format wins over request-level preferences.
          const configWireFormat = providerConfig.wireFormat;
          if (configWireFormat === "responses" || configWireFormat === "chatCompletions") {
            muxProviderOptions ??= {};
            muxProviderOptions.openai = {
              ...muxProviderOptions.openai,
              wireFormat: configWireFormat,
            };
          }

          // Resolve effective wireFormat once — used by both fetch wrapper and model selection.
          // Includes request-level overrides from muxProviderOptions, not just config.
          const effectiveWireFormat = muxProviderOptions?.openai?.wireFormat ?? "responses";

          const capabilityModel = resolveModelForMetadata(fullModelId, providersConfig);
          const modelTier = openaiGptTier(capabilityModel);
          const baseFetch = getProviderFetch(providerConfig);
          const codexOauthService = self.oauthServices?.codexOauthService;
          const webSocketTransportEnabled =
            (providerConfig as { webSocketTransportEnabled?: unknown })
              .webSocketTransportEnabled === true;

          // Wrap fetch so Codex OAuth Responses requests are normalized before
          // they are rerouted from api.openai.com to chatgpt.com's Codex backend.
          const fetchWithOpenAICodexNormalization = Object.assign(
            async (
              input: Parameters<typeof fetch>[0],
              init?: Parameters<typeof fetch>[1]
            ): Promise<Response> => {
              try {
                const urlString = getFetchInputUrl(input);

                const method = (init?.method ?? "GET").toUpperCase();
                const isOpenAIResponses = /\/v1\/responses(\?|$)/.test(urlString);
                const isOpenAIChatCompletions = /\/chat\/completions(\?|$)/.test(urlString);

                let nextInput: Parameters<typeof fetch>[0] = input;
                let nextInit: Parameters<typeof fetch>[1] | undefined = init;
                let reroutedThroughCodexOauth = false;

                const body = init?.body;
                // Only parse the JSON body when routing through Codex OAuth, since Codex
                // requires instruction lifting, store=false, and stripping unsupported
                // Responses fields like `truncation`.
                if (
                  shouldRouteThroughCodexOauth &&
                  isOpenAIResponses &&
                  method === "POST" &&
                  typeof body === "string"
                ) {
                  try {
                    const headers = new Headers(init?.headers);
                    headers.delete("content-length");
                    // Codex derives its cache routing key from session-id, not the body key.
                    // Reuse Xum's stable scope so successive OAuth turns reach the same cache.
                    const { prompt_cache_key: promptCacheKey } = JSON.parse(body) as {
                      prompt_cache_key?: unknown;
                    };
                    if (
                      !headers.has("session-id") &&
                      typeof promptCacheKey === "string" &&
                      promptCacheKey.length > 0
                    ) {
                      // UTF-8 replaces lone surrogates before encoding project names for HTTP headers.
                      headers.set(
                        "session-id",
                        encodeURIComponent(Buffer.from(promptCacheKey).toString())
                      );
                    }
                    nextInit = {
                      ...init,
                      headers,
                      body: normalizeCodexResponsesBody(body, modelTier),
                    };
                  } catch {
                    // If body isn't JSON, fall through to normal fetch (but still allow Codex routing).
                  }
                }

                if (
                  shouldRouteThroughCodexOauth &&
                  effectiveWireFormat !== "chatCompletions" &&
                  (isOpenAIResponses || isOpenAIChatCompletions)
                ) {
                  if (!codexOauthService) {
                    throw new Error("Codex OAuth service not initialized");
                  }

                  const authResult = await codexOauthService.getValidAuth();
                  if (!authResult.success) {
                    throw new Error(authResult.error);
                  }

                  const headers = new Headers(nextInit?.headers);
                  headers.set("Authorization", `Bearer ${authResult.data.access}`);
                  if (authResult.data.accountId) {
                    headers.set("ChatGPT-Account-Id", authResult.data.accountId);
                  }

                  nextInput = CODEX_ENDPOINT;
                  nextInit = { ...(nextInit ?? {}), headers };
                  reroutedThroughCodexOauth = true;
                }

                const response = await baseFetch(nextInput, nextInit);
                return reroutedThroughCodexOauth
                  ? markCodexOauthRoutedResponse(response)
                  : response;
              } catch (error) {
                // For normal OpenAI (API key) requests, fall back to the original fetch on unexpected errors.
                // For Codex OAuth routing, failures should surface (falling back would hit api.openai.com).
                if (shouldRouteThroughCodexOauth) {
                  throw error;
                }
                return baseFetch(input, init);
              }
            },
            "preconnect" in baseFetch && typeof baseFetch.preconnect === "function"
              ? {
                  preconnect: baseFetch.preconnect.bind(baseFetch),
                }
              : {}
          );

          const webSocketTransport = createOpenAIWebSocketTransportFetch({
            // Codex OAuth requests must keep using the HTTP fetch wrapper above so
            // Xum can rewrite the endpoint and attach ChatGPT OAuth headers.
            enabled:
              webSocketTransportEnabled &&
              effectiveWireFormat === "responses" &&
              !shouldRouteThroughCodexOauth,
            baseFetch: fetchWithOpenAICodexNormalization as typeof fetch,
            // The upstream WebSocket fetch defaults to api.openai.com. Pass Xum's
            // resolved base URL so custom/proxied OpenAI endpoints are not bypassed.
            webSocketUrl: resolveOpenAIWebSocketResponsesUrl(configWithCreds.baseURL),
          });

          // Lazy-load OpenAI provider to reduce startup time
          const { createOpenAI } = yield* Effect.promise(async () => PROVIDER_REGISTRY.openai());
          const createNativeModel = (fetch: typeof webSocketTransport.fetch) => {
            const provider = createOpenAI({ ...configWithCreds, fetch });
            return effectiveWireFormat === "chatCompletions"
              ? provider.chat(modelId)
              : provider.responses(modelId);
          };
          // Inject tiers before dispatch. Use the Codex backend's tier rules, not the SDK's
          // API model rules, for OAuth. Mapped IDs also need to bypass the SDK's model rules.
          // Explicit mappings forward the requested tier for upstream validation;
          // only unmapped native IDs retain the SDK's name-based restrictions.
          const isMappedAlias = capabilityModel !== fullModelId;
          const preservedModel = createOpenAIModelWithPreservedOptions(
            createNativeModel,
            webSocketTransport.fetch,
            {
              serviceTierAvailable:
                shouldRouteThroughCodexOauth || (serviceTierAvailable && isMappedAlias),
              wireModelId: modelId,
              // Codex OAuth needs no gate: normalizeCodexResponsesBody's allowlist drops access_programs.
              cyberAccessProgramAvailable: true,
            }
          );
          const model =
            effectiveWireFormat === "chatCompletions"
              ? clampGpt6ChatCompletionsToolReasoning(preservedModel, capabilityModel)
              : preservedModel;
          if (webSocketTransport.active) {
            attachLanguageModelCleanup(model, webSocketTransport.close);
          }

          const injectModelOpenAIStore = (storeValue: unknown, mode: "default" | "force"): void => {
            assert(typeof storeValue === "boolean", "OpenAI store override must be boolean");
            const store = storeValue;

            const injectStoreFlag = (
              options: Parameters<typeof model.doStream>[0]
            ): Parameters<typeof model.doStream>[0] => {
              const openaiOpts =
                (options.providerOptions?.openai as Record<string, unknown> | undefined) ?? {};
              return {
                ...options,
                providerOptions: {
                  ...options.providerOptions,
                  openai: mode === "force" ? { ...openaiOpts, store } : { store, ...openaiOpts },
                },
              };
            };

            const originalDoStream = model.doStream.bind(model);
            const originalDoGenerate = model.doGenerate.bind(model);
            model.doStream = (options) => originalDoStream(injectStoreFlag(options));
            model.doGenerate = (options) => originalDoGenerate(injectStoreFlag(options));
          };

          const configuredOpenAIStore = muxProviderOptions?.openai?.store;
          if (typeof configuredOpenAIStore === "boolean") {
            // Inject configured OpenAI store as a request-level default so callers
            // that omit providerOptions still honor global ZDR settings.
            injectModelOpenAIStore(configuredOpenAIStore, "default");
          }

          // Skip Codex OAuth routing for chatCompletions — the Codex endpoint
          // only accepts Responses API format, so chat-completions requests would fail.
          if (shouldRouteThroughCodexOauth && effectiveWireFormat !== "chatCompletions") {
            // OAuth can consume paid Business workspace credits. Keep API-equivalent cost estimates;
            // authentication does not prove that usage is free.
            // Apply this policy to new requests only. Do not migrate historical usage.

            // Codex OAuth requires store=false and must override any request-level
            // setting to avoid unresolved item_reference lookups.
            injectModelOpenAIStore(false, "force");
          }
          return Ok(model);
        }

        // Handle xAI provider
        if (providerName === "xai") {
          // Resolve credentials from config + env (single source of truth)
          const creds = resolveProviderCredentials("xai", providerConfig);
          if (!creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const resolvedApiKey = creds.apiKey;

          const baseFetch = getProviderFetch(providerConfig);
          const { apiKey: _apiKey, baseURL, headers, ...extraOptions } = providerConfig;

          const { searchParameters, serviceTier, ...restOptions } = extraOptions as {
            searchParameters?: Record<string, unknown>;
            serviceTier?: unknown;
          } & Record<string, unknown>;

          if (searchParameters && muxProviderOptions) {
            const existingXaiOverrides = muxProviderOptions.xai ?? {};
            muxProviderOptions.xai = {
              ...existingXaiOverrides,
              searchParameters:
                existingXaiOverrides.searchParameters ??
                (searchParameters as XaiProviderOptions["searchParameters"]),
            };
          }

          // Frontier Grok uses the Responses API so @ai-sdk/xai surfaces exact billed
          // cost metadata (including Priority Processing). Mapped provider aliases inherit
          // that capability; older custom model strings stay on Chat Completions for
          // legacy search_parameters compatibility.
          const capabilityModel = resolveModelForMetadata(`xai:${modelId}`, providersConfig);
          const isFrontierGrok = isGrokFrontierModel(capabilityModel);

          const xaiTier = resolveXAIServiceTier({
            requestTier: muxProviderOptions?.xai?.serviceTier,
            configuredTier: serviceTier,
            chatServiceTier,
            followsChat: isFrontierGrok,
            getServiceTierOverride: opts?.getServiceTierOverride,
          });

          const { createXai } = yield* Effect.promise(async () => PROVIDER_REGISTRY.xai());
          const providerFetch = wrapFetchWithXAIServiceTier(
            baseFetch,
            xaiTier.serviceTier,
            xaiTier.getLiveServiceTier
          );
          const provider = createXai({
            apiKey: resolvedApiKey,
            baseURL: creds.baseUrl ?? baseURL,
            headers,
            ...restOptions,
            fetch: providerFetch,
          });
          const model = isFrontierGrok ? provider.responses(modelId) : provider.chat(modelId);

          // Frontier Grok Responses: force store=false by default so ZDR and non-ZDR share
          // one path. buildProviderOptions already defaults this; inject here too so
          // callers that omit providerOptions still get ZDR-safe requests.
          if (isGrokFrontierModel(capabilityModel)) {
            injectGrokStoreDefault(model, muxProviderOptions?.xai?.store);
          }

          return Ok(model);
        }

        // Handle Ollama provider
        if (providerName === "ollama") {
          // Ollama doesn't require API key - it's a local service
          const baseFetch = getProviderFetch(providerConfig);

          // Lazy-load Ollama provider to reduce startup time
          const { createOllama } = yield* Effect.promise(async () => PROVIDER_REGISTRY.ollama());
          const providerFetch = baseFetch;
          const provider = createOllama({
            ...providerConfig,
            fetch: providerFetch,
            // Use strict mode for better compatibility with Ollama API
            compatibility: "strict",
          });
          return Ok(withToolTypeArraysAsAnyOf(provider(modelId)));
        }

        // Handle OpenRouter provider
        if (providerName === "openrouter") {
          if (serviceTierDefault) {
            serviceTierDefault.namespace = "openrouter";
            serviceTierDefault.option = "service_tier";
          }
          // Resolve credentials from config + env (single source of truth)
          const creds = resolveProviderCredentials("openrouter", providerConfig);
          if (!creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const resolvedApiKey = creds.apiKey;
          const baseFetch = getProviderFetch(providerConfig);

          // Extract standard provider settings and Xum-local metadata before building extraBody
          // so none of them leak into request bodies as junk top-level fields. baseURL must be
          // stripped by its post-rename spelling — the baseUrl→baseURL rewrite above runs before
          // the provider branches, so the lowercase key never matches it here — and apiKeyFile
          // is a local filesystem path that must never reach the wire. OpenRouter also has a
          // request-level `models` fallback field capped at 3 entries; our configured `models`
          // catalog can be longer and must not be forwarded as request input. Remaining
          // unrecognized keys pass through as request options (the verbatim-parity contract).
          const {
            apiKey: _apiKey,
            apiKeyFile: _apiKeyFile,
            baseUrl,
            baseURL: _baseURL,
            headers,
            fetch: _fetch,
            enabled: _enabled,
            providerType: _providerType,
            displayName: _displayName,
            models: _models,
            modelParameters: _modelParameters,
            ...extraOptions
          } = providerConfig;

          // OpenRouter routing options that need to be nested under "provider" in API request
          // See: https://openrouter.ai/docs/features/provider-routing
          const OPENROUTER_ROUTING_OPTIONS = [
            "order",
            "allow_fallbacks",
            "only",
            "ignore",
            "require_parameters",
            "data_collection",
            "sort",
            "quantizations",
          ];

          // Build extraBody: routing options go under "provider", others stay at root
          const routingOptions: Record<string, unknown> = {};
          const otherOptions: Record<string, unknown> = {};

          for (const [key, value] of Object.entries(extraOptions)) {
            if (OPENROUTER_ROUTING_OPTIONS.includes(key)) {
              routingOptions[key] = value;
            } else {
              otherOptions[key] = value;
            }
          }

          // Config-level `extraBody` is the OpenRouter SDK's own settings key for
          // extra request-body fields (verbatim-parity contract), so lift its
          // entries to the body root instead of shipping a literal nested
          // "extraBody" field; on a key collision the extraBody spelling wins as
          // the more explicit intent. Non-object values are dropped.
          const configExtraBody = otherOptions.extraBody;
          delete otherOptions.extraBody;
          if (
            typeof configExtraBody === "object" &&
            configExtraBody !== null &&
            !Array.isArray(configExtraBody)
          ) {
            Object.assign(otherOptions, configExtraBody);
          }

          // Session key semantics: an explicit config session_id (top-level or
          // via extraBody) wins over the per-workspace default, and null or any
          // non-string disables session tagging — stripped rather than forwarded,
          // since OpenRouter's contract is a string of at most 256 chars. A
          // configured x-session-id header is the documented header spelling of
          // the same key; the body field would win server-side, so never stamp
          // over it.
          const hasExplicitSessionId = "session_id" in otherOptions;
          if (hasExplicitSessionId && typeof otherOptions.session_id !== "string") {
            delete otherOptions.session_id;
          } else if (typeof otherOptions.session_id === "string") {
            // Normalize explicit overrides to the cap too: forwarding an
            // overlong key verbatim would fail every request on that provider.
            otherOptions.session_id = clampOpenRouterSessionId(otherOptions.session_id);
          }
          const hasSessionIdHeader = Object.keys(headers ?? {}).some(
            (headerName) => headerName.toLowerCase() === "x-session-id"
          );

          // Build extraBody with provider nesting if routing options exist
          let extraBody: Record<string, unknown> | undefined;
          if (Object.keys(routingOptions).length > 0) {
            extraBody = { provider: routingOptions, ...otherOptions };
          } else if (Object.keys(otherOptions).length > 0) {
            extraBody = otherOptions;
          }

          // Per-workspace session grouping: session_id is OpenRouter's explicit
          // sticky-routing key (a workspace's turns keep hitting the same
          // upstream provider's prompt cache even as the opening messages change
          // between requests) and groups the workspace's requests in the
          // Sessions view of its Logs page. A workspace is mux's conversation
          // unit, so its id is the session key.
          // See: https://openrouter.ai/docs/guides/best-practices/prompt-caching
          if (opts?.workspaceId != null && !hasExplicitSessionId && !hasSessionIdHeader) {
            extraBody = {
              ...extraBody,
              session_id: clampOpenRouterSessionId(
                `${XUM_OPENROUTER_SESSION_ID_PREFIX}${opts.workspaceId}`
              ),
            };
          }

          // Lazy-load OpenRouter provider to reduce startup time
          const { createOpenRouter } = yield* Effect.promise(async () =>
            PROVIDER_REGISTRY.openrouter()
          );
          const providerFetch = baseFetch;
          const provider = createOpenRouter({
            apiKey: resolvedApiKey,
            baseURL: creds.baseUrl ?? baseUrl,
            headers,
            fetch: providerFetch,
            extraBody,
          });
          return Ok(provider(modelId));
        }

        // Handle Amazon Bedrock provider
        if (providerName === "bedrock") {
          // Resolve region from config + env (single source of truth)
          const creds = resolveProviderCredentials("bedrock", providerConfig);
          if (!creds.isConfigured || !creds.region) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const { region } = creds;

          // Optional AWS shared config profile name (equivalent to AWS_PROFILE).
          // Useful for SSO profiles when Xum isn't launched with AWS_PROFILE set.
          const profile =
            typeof providerConfig.profile === "string" && providerConfig.profile.trim()
              ? providerConfig.profile.trim()
              : undefined;

          const baseFetch = getProviderFetch(providerConfig);
          const providerFetch = baseFetch;
          const { createAmazonBedrock } = yield* Effect.promise(async () =>
            PROVIDER_REGISTRY.bedrock()
          );

          // Check if explicit credentials are provided in config
          const hasExplicitCredentials =
            providerConfig.accessKeyId && providerConfig.secretAccessKey;

          if (hasExplicitCredentials) {
            // Use explicit credentials from providers.jsonc
            const provider = createAmazonBedrock({
              ...providerConfig,
              region,
              fetch: providerFetch,
            });
            return Ok(provider(modelId));
          }

          // Check for Bedrock bearer token (simplest auth) - from config or environment
          // The SDK's apiKey option maps to AWS_BEARER_TOKEN_BEDROCK
          const bearerToken =
            typeof providerConfig.bearerToken === "string" ? providerConfig.bearerToken : undefined;

          if (bearerToken) {
            const provider = createAmazonBedrock({
              region,
              apiKey: bearerToken,
              fetch: providerFetch,
            });
            return Ok(provider(modelId));
          }

          // Check if AWS_BEARER_TOKEN_BEDROCK env var is set
          if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
            // SDK automatically picks this up via apiKey option
            const provider = createAmazonBedrock({
              region,
              fetch: providerFetch,
            });
            return Ok(provider(modelId));
          }

          // Use AWS credential provider chain for flexible authentication:
          // - Environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)
          // - Shared credentials file (~/.aws/credentials)
          // - EC2 instance profiles
          // - ECS task roles
          // - EKS service account (IRSA)
          // - SSO credentials
          // - And more...
          const provider = createAmazonBedrock({
            region,
            credentialProvider: fromNodeProviderChain(profile ? { profile } : {}),
            fetch: providerFetch,
          });
          return Ok(provider(modelId));
        }

        if (providerName === "google-vertex") {
          return yield* createGoogleVertexModelEffect(providerConfig, modelId);
        }

        // GitHub Copilot chooses a stock OpenAI chat model or a custom Responses model per route.
        if (providerName === "github-copilot") {
          const creds = resolveProviderCredentials(
            "github-copilot" as ProviderName,
            providerConfig
          );
          if (!creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const resolvedApiKey = creds.apiKey;

          const availableModels = getConfiguredProviderModelIds(providerConfig);
          if (!isCopilotModelAccessible(modelId, availableModels)) {
            return Err({
              type: "model_not_available",
              provider: providerName,
              modelId,
            });
          }

          const baseFetch = getProviderFetch(providerConfig);
          const copilotFetchFn = async (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1]
          ) => {
            const headers = new Headers(input instanceof Request ? input.headers : undefined);
            if (init?.headers) {
              for (const [key, value] of new Headers(init.headers).entries()) {
                headers.set(key, value);
              }
            }
            headers.set("Authorization", `Bearer ${resolvedApiKey ?? ""}`);
            headers.set("Openai-Intent", "conversation-edits");

            // Copilot's custom Responses serializer already builds its request.
            // Codex OAuth pruning would strip Fast, including at custom /v1 URLs.
            const nextInit: Parameters<typeof fetch>[1] = { ...init, headers };

            // Resolve request body text for billing classification.
            // Standard AI SDK path: init.body is a JSON string.
            // Request object path: clone + read body text so the original stream
            // remains intact for the real network request.
            let originalBodyText: string | undefined;
            if (typeof init?.body === "string") {
              originalBodyText = init.body;
            } else if (input instanceof Request) {
              try {
                originalBodyText = await input.clone().text();
              } catch {
                // Fall back to undefined so classifyCopilotInitiator defaults to "user".
              }
            }

            // GitHub Copilot uses X-Initiator to determine premium request billing.
            // "user" = consumes a premium request; "agent" = free (tool/agent work).
            // If the caller explicitly marked this as agent-initiated (e.g., sub-agent,
            // compaction, internal utility), skip the heuristic and always use "agent".
            const initiator =
              opts?.agentInitiated === true ? "agent" : classifyCopilotInitiator(originalBodyText);
            headers.set("X-Initiator", initiator);
            headers.delete("x-api-key");
            return baseFetch(input, nextInit);
          };
          const copilotFetch = Object.assign(copilotFetchFn, baseFetch) as typeof fetch;
          const providerFetch = copilotFetch;
          const baseURL = providerConfig.baseURL ?? "https://api.githubcopilot.com";
          const apiMode = selectCopilotApiMode(modelId);
          const outboundCopilotModelId = toCopilotModelId(modelId);
          log.debug(`GitHub Copilot model ${modelId} using ${apiMode} API mode`);

          if (apiMode === "responses") {
            if (serviceTierDefault) {
              serviceTierDefault.namespace = "github-copilot";
            }
            // Copilot Codex models use a custom Responses language model
            // that handles Copilot's SSE stream quirks (rotating item_id,
            // text arriving via output_text.delta rather than inline).
            const model = new CopilotResponsesLanguageModel({
              modelId: outboundCopilotModelId,
              fetch: providerFetch,
              baseUrl: baseURL,
            });
            return Ok(model as LanguageModel);
          }

          const { createOpenAI } = yield* Effect.promise(async () => PROVIDER_REGISTRY.openai());
          // Apply the live pick after translating Copilot's public options; otherwise
          // their stale tier would overwrite the new OpenAI-wire value.
          const liveTierOverrides = serviceTierDefault?.liveOverrides;
          if (serviceTierDefault) serviceTierDefault.liveOverrides = undefined;
          const providerOptionsNamespace = resolveProviderOptionsNamespaceKey(
            "openai",
            "github-copilot"
          );
          const provider = createOpenAI({
            // Preserve Copilot's provider identity for usage and diagnostics.
            name: providerOptionsNamespace,
            baseURL,
            apiKey: "copilot", // placeholder, actual auth via custom fetch
            fetch: providerFetch,
          });
          return Ok(
            wrapLanguageModel({
              model: provider.chat(outboundCopilotModelId),
              middleware: {
                specificationVersion: "v4",
                // OpenAI's Chat parser reads "openai" even on a named provider.
                // Keep Copilot's public namespace, translating only at the adapter.
                transformParams: ({ params }) =>
                  Promise.resolve({
                    ...params,
                    providerOptions: {
                      ...params.providerOptions,
                      openai: {
                        ...params.providerOptions?.openai,
                        ...params.providerOptions?.[providerOptionsNamespace],
                        ...liveTierOverrides?.(),
                      },
                    },
                  }),
              },
            })
          );
        }

        // Coder AI Bridge: per-origin endpoints under <deployment>/api/v2/aibridge,
        // authenticated with Coder OAuth access tokens (refreshed per request).
        if (providerName === "coder") {
          const creds = resolveProviderCredentials("coder", providerConfig);
          if (!creds.isConfigured || !creds.deploymentUrl) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const deploymentUrl = creds.deploymentUrl;

          const coderOauthService = self.oauthServices?.coderOauthService;
          if (!coderOauthService) {
            return Err({
              type: "invalid_model_string",
              message: "Coder OAuth service not initialized",
            });
          }

          // Model IDs are <providerName>/<modelId> because
          // the gateway has no cross-provider routing: each configured provider
          // instance is mounted at /<name>/... and only serves its own wire
          // format. The FIRST slash separates the instance name (names cannot
          // contain slashes) from the upstream model ID (which can — e.g.
          // OpenRouter's vendor/model IDs). The instance's type — from the
          // discovered provider list, the user-managed additionalProviders
          // escape hatch, or the default name === type convention — selects the
          // wire protocol to speak.
          const separatorIndex = modelId.indexOf("/");
          const gatewayProviderName = separatorIndex > 0 ? modelId.slice(0, separatorIndex) : "";
          const originModelId = separatorIndex > 0 ? modelId.slice(separatorIndex + 1) : "";
          const gatewayProvider = gatewayProviderName
            ? resolveCoderGatewayProvider(
                gatewayProviderName,
                parseCoderGatewayProviders(
                  (providerConfig as { discoveredProviders?: unknown }).discoveredProviders
                ),
                parseCoderGatewayProviders(
                  (providerConfig as { additionalProviders?: unknown }).additionalProviders
                )
              )
            : null;
          if (!gatewayProvider || !originModelId) {
            return Err({
              type: "invalid_model_string",
              message: `Invalid Coder model "${modelId}". Expected coder:<provider>/<model> where <provider> is an AI Gateway provider on the deployment (e.g. coder:anthropic/<model>). Unknown provider names can be declared under the coder provider's additionalProviders setting.`,
            });
          }
          const wire = coderGatewayWireProtocol(gatewayProvider.type, originModelId);
          if (!wire) {
            return Err({
              type: "invalid_model_string",
              message: `The Coder AI Gateway provider "${gatewayProvider.name}" (type ${gatewayProvider.type}) is not supported by Xum.`,
            });
          }

          // Per-request auth wrapper: getValidAuth() transparently refreshes and
          // persists rotated tokens, so long sessions never send stale tokens.
          const baseFetch = getProviderFetch(providerConfig);
          const coderFetchFn = async (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1]
          ) => {
            const authResult = await coderOauthService.getValidAuth();
            if (!authResult.success) {
              throw new Error(authResult.error);
            }
            // This model instance captured its deployment URL at creation time.
            // If the user has since logged in to a DIFFERENT deployment, the
            // current credential must not be attached to this model's (old) base
            // URL — that would send the new deployment's bearer token to the old
            // host. Fail the request instead; a freshly created model picks up
            // the new deployment.
            if (authResult.data.deploymentUrl !== deploymentUrl) {
              throw new Error(
                "Coder deployment changed since this model was created. Retry the request."
              );
            }

            const headers = new Headers(input instanceof Request ? input.headers : undefined);
            if (init?.headers) {
              for (const [key, value] of new Headers(init.headers).entries()) {
                headers.set(key, value);
              }
            }
            headers.set("Authorization", `Bearer ${authResult.data.access}`);
            // The Anthropic SDK authenticates via x-api-key; the bridge reads the
            // Bearer token instead, so drop the placeholder key.
            headers.delete("x-api-key");
            return baseFetch(input, { ...init, headers });
          };
          const coderFetch = Object.assign(coderFetchFn, baseFetch) as typeof fetch;

          const gatewayBaseUrl = coderAibridgeBaseUrl(deploymentUrl, gatewayProvider.name);
          if (wire === "anthropic") {
            const disableBeta = muxProviderOptions?.anthropic?.disableBetaFeatures === true;
            const coderRoute = { route: `coder:${gatewayProvider.name}`, modelString };
            // Same cache_control normalization as direct Anthropic:
            // the bridge forwards origin-shaped payloads to the real Anthropic API.
            const providerFetch = wrapFetchWithAnthropicCacheControl(
              self.keepWarmFetch(
                coderFetch,
                opts,
                coderRoute,
                effectiveAnthropicCacheTtl,
                !disableBeta,
                promptCacheKeepWarmOn
              ),
              effectiveAnthropicCacheTtl,
              {
                injectCacheControl: !disableBeta,
                observeFinalBody: self.promptCacheObserver(opts, coderRoute),
                routeIdentity: coderRoute,
              }
            );
            const { createAnthropic } = yield* Effect.promise(async () =>
              PROVIDER_REGISTRY.anthropic()
            );
            const provider = createAnthropic({
              apiKey: "coder", // placeholder; real auth injected by the fetch wrapper
              baseURL: gatewayBaseUrl,
              fetch: providerFetch,
            });
            return Ok(provider(originModelId));
          }

          if (gatewayProvider.type === "google") {
            // Gemini's OpenAI compatibility layer emits thoughts only for an
            // extra_body thinking_config (see buildProviderOptions), inline in
            // content. @ai-sdk/openai drops both the passthrough and reasoning;
            // the compatible SDK forwards one and parses reasoning_content,
            // which wrapFetchWithGeminiThoughts produces from the inline thoughts.
            const provider = createOpenAICompatible({
              name: CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE,
              baseURL: gatewayBaseUrl,
              fetch: wrapFetchWithGeminiThoughts(wrapFetchWithChatToolCallIndexes(coderFetch)),
              // Match @ai-sdk/openai's chat requests: streamed usage and json_schema outputs.
              includeUsage: true,
              supportsStructuredOutputs: true,
              transformRequestBody: toGeminiOpenAICompatBody,
            });
            return Ok(provider(originModelId));
          }

          const { createOpenAI } = yield* Effect.promise(async () => PROVIDER_REGISTRY.openai());
          return Ok(
            createCoderOpenAIWireModel(createOpenAI, {
              wire,
              baseURL: gatewayBaseUrl,
              modelId: originModelId,
              fetch: coderFetch,
              serviceTierAvailable,
              // A Coder-scoped "Treat as" mapping (coder:compat/team-luna → openai:gpt-6-luna)
              // is the only capability identity an openai-compat instance has; the raw
              // originModelId would miss the clamp. Same resolution as buildProviderOptions.
              capabilityModel: resolveModelForMetadata(`coder:${modelId}`, providersConfig),
            })
          );
        }

        // Generic handler for simple providers (standard API key + factory pattern)
        // (mirrored for Google by createEvaluationModelEffect — keep credential
        // merging in sync)
        // Providers with custom logic (anthropic, openai, xai, ollama, openrouter, bedrock,
        // github-copilot) are handled explicitly above. New providers using the standard pattern need
        // only be added to PROVIDER_DEFINITIONS - no code changes required here.
        const providerDef = PROVIDER_DEFINITIONS[providerName as ProviderName];
        if (providerDef) {
          // Resolve credentials from config + env (single source of truth)
          const creds = resolveProviderCredentials(providerName as ProviderName, providerConfig);
          if (providerDef.requiresApiKey && !creds.isConfigured) {
            return Err({ type: "api_key_not_found", provider: providerName });
          }
          const resolvedApiKey = creds.apiKey;

          // Lazy-load and create provider using factoryName from definition
          const providerModule = (yield* Effect.promise(async () =>
            providerDef.import()
          )) as Record<
            string,
            (config: Record<string, unknown>) => (modelId: string) => LanguageModelV4
          >;
          const factory = providerModule[providerDef.factoryName];
          if (!factory) {
            return Err({
              type: "provider_not_supported",
              provider: providerName,
            });
          }

          // Merge resolved credentials into config
          const configWithCreds = {
            ...providerConfig,
            ...(resolvedApiKey && { apiKey: resolvedApiKey }),
            ...(creds.baseUrl && !providerConfig.baseURL && { baseURL: creds.baseUrl }),
          };

          const providerFetch = getProviderFetch(providerConfig);
          // Meta serves the OpenAI Responses wire through @ai-sdk/openai; other generic
          // providers' models come back as built.
          return Ok(
            withUnsetToolStrictOmitted(
              (fetch) => factory({ ...configWithCreds, fetch })(modelId),
              providerFetch
            )
          );
        }

        return Err({
          type: "provider_not_supported",
          provider: providerName,
        });
      }
    );
    return pipeline.pipe(
      Effect.map((result) => {
        if (result.success && serviceTierDefault && typeof result.data !== "string") {
          // Headless callers may never rebuild providerOptions. Pin the validated
          // creation-time tier on both model methods, without rereading config.
          injectProviderOptionsDefaults(
            result.data,
            serviceTierDefault.namespace,
            { [serviceTierDefault.option]: serviceTierDefault.value },
            serviceTierDefault.liveOverrides
          );
        }
        if (result.success && anthropicFastMode && typeof result.data !== "string") {
          // @ai-sdk/anthropic adds the fast-mode beta header for this option.
          injectProviderOptionsDefaults(
            result.data,
            "anthropic",
            anthropicFastMode.defaults,
            anthropicFastMode.liveOverrides
          );
        }
        return result;
      }),
      // Parity with the pre-Effect whole-pipeline try/catch: any throw —
      // synchronous (SDK constructors, URL parsing) or a rejected provider
      // module import — folds into the same "unknown" wire error. Defects
      // carry the raw thrown value, so getErrorMessage sees the identical
      // error the old catch block received.
      Effect.catchDefect((error) => {
        const errorMessage = getErrorMessage(error);
        return Effect.succeed(
          Err<SendMessageError>({ type: "unknown", raw: `Failed to create model: ${errorMessage}` })
        );
      })
    );
  }

  /** Create a model and its complete request options from one config/route decision. */
  async createModelWithPinnedOptions(
    modelString: string,
    opts: {
      thinkingLevel?: ThinkingLevel;
      providerOptions?: MuxProviderOptions;
    } & Pick<
      CreateModelOptions,
      "agentInitiated" | "workspaceId" | "getAnthropicCacheTtlOverride"
    > = {}
  ): Promise<Result<PinnedModelOptions, SendMessageError>> {
    const { thinkingLevel, providerOptions, ...createOptions } = opts;
    const providersConfig = this.providersConfigStore.loadProvidersConfig() ?? {};
    const optionsProvidersConfig = this.providerService.getConfig(providersConfig);
    const optionsMuxProviderOptions = structuredClone(providerOptions ?? {});
    const result = await this.resolveAndCreateModel(
      modelString,
      thinkingLevel,
      optionsMuxProviderOptions,
      { ...createOptions, providersConfig }
    );
    if (!result.success) return result;

    const { coderWire } = result.data;
    if (coderWire?.origin === "openai") {
      // Coder's SDK protocol comes from the selected instance, not direct
      // OpenAI preferences (or a caller's requested wire format).
      optionsMuxProviderOptions.openai = {
        ...optionsMuxProviderOptions.openai,
        wireFormat:
          coderGatewayWireProtocol(coderWire.providerType, coderWire.modelId) === "openai-responses"
            ? "responses"
            : "chatCompletions",
      };
    }

    const onCoderRoute = result.data.effectiveModelString.startsWith("coder:");
    const custom = isCustomProviderConfig(providersConfig[modelString.split(":", 1)[0]]);
    // Preserve scoped aliases on Coder/custom routes, but fallback options and
    // pricing must follow the provider that actually created the model.
    const fallbackModel = normalizeToCanonical(result.data.effectiveModelString);
    const optionsModelString =
      modelString.startsWith("coder:") && !custom && !onCoderRoute ? fallbackModel : modelString;
    return Ok({
      model: result.data.model,
      effectiveModelString: result.data.effectiveModelString,
      wireProviderName: result.data.wireProviderName,
      metadataModel: resolveModelForMetadata(
        custom || onCoderRoute ? modelString : fallbackModel,
        providersConfig
      ),
      optionsModelString,
      optionsProvidersConfig,
      optionsMuxProviderOptions,
      optionsRouteProvider: result.data.routeProvider,
    });
  }

  /**
   * Resolve a model string to an AI SDK evaluation model instance for the
   * workflow `evaluate()` primitive.
   *
   * A narrow sibling of createModelCoreEffect, NOT a refactor of it: only direct
   * API-key routes of EVALUATION_PROVIDERS are supported; Codex OAuth, every
   * gateway (Coder, Copilot, OpenRouter, Bedrock), custom providers
   * and providers without an evaluation factory are intentional typed
   * rejections (EvaluationResolveError) so the caller can name the fix instead
   * of silently re-routing a billable call. Each provider branch mirrors ~20
   * lines of the chat path (cross-referenced at both sites) rather than
   * threading evaluation through the 1.3k-line chat switch.
   *
   * Never performs network I/O: this proves configuration validity only, not
   * that the remote model supports evaluation. Evaluation models are not
   * LanguageModels, so DevTools middleware, wrapLanguageModel and
   * injectProviderOptionsDefaults deliberately do not apply.
   */
  createEvaluationModel(
    modelString: string
  ): Promise<Result<PinnedEvaluationModel, EvaluationResolveError>> {
    return Effect.runPromise(this.createEvaluationModelEffect(modelString));
  }

  private createEvaluationModelEffect(
    modelString: string
  ): Effect.Effect<Result<PinnedEvaluationModel, EvaluationResolveError>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    return Effect.gen(function* () {
      // Perf harness replay mode (XUM_REPLAY_TAPES): see createModelEffect. The typed error has
      // no free text, so the reason is logged.
      if (isSessionTapeReplayMode()) {
        log.warn("Evaluation model refused", { error: SESSION_TAPE_REPLAY_READ_ONLY_MESSAGE });
        return Err<EvaluationResolveError>({ reason: "unsupported-route" });
      }
      if (isMockAiMode()) {
        log.debug("Evaluation model refused", { error: MOCK_AI_MODEL_REFUSED_MESSAGE });
        return Err<EvaluationResolveError>({ reason: "unsupported-route" });
      }
      // ONE providers.jsonc read for the shadow check, routing, credentials and
      // construction (same single-snapshot rule as resolveAndCreateModelEffect).
      const providersConfig = self.providersConfigStore.loadProvidersConfig() ?? {};

      const [rawProviderName, rawModelId] = parseModelString(modelString);
      if (!rawProviderName || !rawModelId) {
        return Err<EvaluationResolveError>({ reason: "unknown-model" });
      }

      // Shadow check on the RAW prefix, BEFORE normalization (mirrors
      // resolveAndCreateModelEffect): a custom provider owning a built-in id is
      // a direct custom endpoint, which the evaluation path does not construct.
      if (isCustomProviderConfig(providersConfig[rawProviderName])) {
        return Err<EvaluationResolveError>({ reason: "unsupported-route", routeKind: "custom" });
      }

      // An explicit gateway prefix is a deliberate gateway selection: reject it
      // instead of rewriting it to the direct route the chat path may fall back to.
      const explicitGateway = getExplicitGatewayProvider(modelString);
      if (explicitGateway != null) {
        return Err<EvaluationResolveError>({
          reason: "unsupported-route",
          routeKind: "gateway",
          providerName: explicitGateway,
        });
      }

      const canonicalModelString = normalizeToCanonical(modelString);
      const [providerName, modelId] = parseModelString(canonicalModelString);
      if (!providerName || !modelId) {
        return Err<EvaluationResolveError>({ reason: "unknown-model" });
      }
      if (!isEvaluationProvider(providerName)) {
        return Err<EvaluationResolveError>({
          reason: "unsupported-provider",
          ...(isValidProvider(providerName) ? { providerName } : {}),
        });
      }

      // routePriority/routeOverrides may prefer a configured gateway for this
      // origin; evaluation only runs on the origin's own direct route.
      const routeContext = self.resolveModelRoute(canonicalModelString, providersConfig);
      // Compared as strings: `typesafe` is not a ProviderName (resolveRoute
      // returns it as a direct route via an unchecked cast), and equality
      // narrowing on the typed field would drop it from `providerName` below.
      const routeProvider: string = routeContext.routeProvider;
      if (routeProvider !== providerName) {
        const routeKind = PROVIDER_DEFINITIONS[routeContext.routeProvider].kind;
        // resolveRoute only ever moves an origin onto a gateway that routes it;
        // a different DIRECT provider would be a routing bug, not a route class.
        assert(
          routeKind !== "direct",
          `resolveRoute moved ${providerName} onto direct provider ${routeContext.routeProvider}`
        );
        return Err<EvaluationResolveError>({
          reason: "unsupported-route",
          routeKind,
          providerName: routeContext.routeProvider,
        });
      }

      let providerConfig: ProviderConfig = providersConfig[providerName] ?? {};
      if (isProviderDisabledInConfig(providerConfig as { enabled?: unknown })) {
        return Err<EvaluationResolveError>({ reason: "unauthorized", providerName });
      }

      // baseUrl → baseURL and attribution headers,
      // exactly as createModelCoreEffect prepares the provider config.
      const { baseUrl, ...configWithoutBaseUrl } = providerConfig;
      providerConfig = baseUrl
        ? { ...configWithoutBaseUrl, baseURL: baseUrl }
        : configWithoutBaseUrl;
      providerConfig = {
        ...providerConfig,
        headers: buildAppAttributionHeaders(providerConfig.headers),
      };
      // A blank configured base URL counts as unset (same as
      // resolveConfigBaseUrl in the credential resolver), so it never shadows a
      // proxy supplied via *_BASE_URL for any of the three providers below.
      const configuredBaseURL =
        typeof providerConfig.baseURL === "string" && providerConfig.baseURL.trim() !== ""
          ? providerConfig.baseURL
          : undefined;
      if (configuredBaseURL === undefined && providerConfig.baseURL !== undefined) {
        // Drop the blank property itself: every provider branch below spreads
        // `providerConfig` into the SDK settings, and with no env fallback the
        // blank string would otherwise reach the SDK as the endpoint.
        const { baseURL: _blankBaseURL, ...withoutBaseURL } = providerConfig;
        providerConfig = withoutBaseURL;
      }

      // `typesafe` is not a ProviderName (no PROVIDER_ENV_VARS entry): its key
      // comes from the reserved providers.jsonc entry or TYPESAFE_API_KEY_ENV_VARS.
      const creds =
        providerName === TYPESAFE_PROVIDER_KEY
          ? resolveTypeSafeCredentials(providerConfig)
          : resolveProviderCredentials(providerName, providerConfig);

      if (providerName === "openai") {
        // Codex OAuth is an auth mode inside OpenAI construction, not a route.
        // Mirror the chat path's shouldRouteThroughCodexOauth decision
        // (createModelCoreEffect, OpenAI branch) so a model the chat path would
        // send through ChatGPT OAuth is rejected here rather than silently
        // switched to the API key.
        const fullModelId = `${providerName}:${modelId}`;
        const codexOauthAllowed = isCodexOauthAllowedModel(fullModelId, providersConfig);
        const storedCodexOauth = parseCodexOauthAuth(providerConfig.codexOauth);
        const codexOauthDefaultAuth =
          providerConfig.codexOauthDefaultAuth === "apiKey" ? "apiKey" : "oauth";
        const configWireFormat = providerConfig.wireFormat;
        const shouldRouteThroughCodexOauth = (() => {
          if (!codexOauthAllowed || !storedCodexOauth) {
            return false;
          }
          if (configWireFormat === "chatCompletions" && creds.isConfigured) {
            return false;
          }
          if (!creds.isConfigured) {
            return true;
          }
          return codexOauthDefaultAuth === "oauth";
        })();
        if (shouldRouteThroughCodexOauth) {
          return Err<EvaluationResolveError>({
            reason: "unsupported-route",
            routeKind: "codex-oauth",
            providerName,
          });
        }
      }

      if (!creds.isConfigured || !creds.apiKey) {
        return Err<EvaluationResolveError>({ reason: "unauthorized", providerName });
      }

      const providerFetch = getProviderFetch(providerConfig);
      let model: EvaluationModelInstance;
      let effectiveBaseURL: string | undefined;
      switch (providerName) {
        case "anthropic": {
          // Mirrors the Anthropic branch of createModelCoreEffect (credential
          // merge + /v1 base URL normalization); no cache_control fetch wrapper
          // because evaluation requests carry no message cache breakpoints.
          const configWithApiKey = { ...providerConfig, apiKey: creds.apiKey };
          const rawBaseURL = configuredBaseURL ?? creds.baseUrl?.trim();
          effectiveBaseURL = rawBaseURL ? normalizeAnthropicBaseURL(rawBaseURL) : undefined;
          const normalizedConfig = effectiveBaseURL
            ? { ...configWithApiKey, baseURL: effectiveBaseURL }
            : configWithApiKey;
          const { createAnthropic } = yield* Effect.promise(async () =>
            PROVIDER_REGISTRY.anthropic()
          );
          model = withAnthropicEvaluationEffort(
            createAnthropic({ ...normalizedConfig, fetch: providerFetch }).decisionModel(modelId),
            modelId
          );
          break;
        }
        case "openai": {
          // Mirrors the API-key path of the OpenAI branch of createModelCoreEffect
          // (credential merge, /v1 base URL normalization, organization); no
          // Codex/WebSocket fetch wrappers and no service-tier injection.
          const rawBaseURL = configuredBaseURL ?? creds.baseUrl;
          effectiveBaseURL = rawBaseURL ? normalizeOpenAICompatibleBaseURL(rawBaseURL) : undefined;
          const configWithCreds = {
            ...providerConfig,
            apiKey: creds.apiKey,
            ...(effectiveBaseURL && { baseURL: effectiveBaseURL }),
            ...(creds.organization && { organization: creds.organization }),
          };
          const { createOpenAI } = yield* Effect.promise(async () => PROVIDER_REGISTRY.openai());
          model = evaluationModelFromLanguageModel(
            createOpenAI({ ...configWithCreds, fetch: providerFetch }).responses(modelId),
            "openai"
          );
          break;
        }
        case "google": {
          // Mirrors the generic provider branch of createModelCoreEffect
          // (credential merge; env base URL when config sets no usable one).
          // The credential resolver already applied config-over-env precedence and trimmed
          // the value; the raw `configuredBaseURL` would keep surrounding whitespace.
          effectiveBaseURL = creds.baseUrl;
          const configWithCreds = {
            ...providerConfig,
            apiKey: creds.apiKey,
            ...(effectiveBaseURL && { baseURL: effectiveBaseURL }),
          };
          const { createGoogleGenerativeAI } = yield* Effect.promise(async () =>
            PROVIDER_REGISTRY.google()
          );
          model = evaluationModelFromLanguageModel(
            createGoogleGenerativeAI({ ...configWithCreds, fetch: providerFetch }).chat(modelId),
            "google"
          );
          break;
        }
        case TYPESAFE_PROVIDER_KEY: {
          // Evaluation-only provider with no chat sibling to mirror: the SDK
          // reads exactly apiKey/baseURL/headers/fetch, so pass those fields
          // rather than spreading the raw providers.jsonc entry. The credential
          // resolver already read the configured base URL
          // and trimmed it; the raw `configuredBaseURL` would embed a stray
          // space before the SDK's `/systemone` suffix.
          effectiveBaseURL = creds.baseUrl;
          model = withTypeSafeScoreLevelLabels(
            createTypeSafeAi({
              apiKey: creds.apiKey,
              ...(effectiveBaseURL && { baseURL: effectiveBaseURL }),
              headers: providerConfig.headers,
              fetch: providerFetch,
            }).decisionModel(modelId)
          );
          break;
        }
      }

      return Ok<PinnedEvaluationModel>({
        model,
        modelString,
        effectiveModelString: canonicalModelString,
        wireProviderName: providerName,
        metadataModel: resolveModelForMetadata(canonicalModelString, providersConfig),
        routeKind: "direct",
        configFingerprint: computeConfigFingerprint({
          providerName,
          baseURL: effectiveBaseURL,
          wireProviderName: providerName,
          effectiveModelString: canonicalModelString,
        }),
      });
    });
  }

  /**
   * Resolve model string (xAI variant mapping + gateway routing) and create the model.
   *
   * Combines the xAI thinking-level variant swap, gateway resolution, and model
   * creation into a single call. Previously this logic was inlined in
   * `AIService.streamMessage()`.
   *
   * @returns On success: the created model + resolution metadata.
   */
  resolveAndCreateModel(
    modelString: string,
    thinkingLevel: ThinkingLevel | undefined,
    muxProviderOptions?: MuxProviderOptions,
    opts?: Omit<CreateModelOptions, "routeContext">
  ): Promise<Result<ResolveAndCreateModelResult, SendMessageError>> {
    return Effect.runPromise(
      this.resolveAndCreateModelEffect(modelString, thinkingLevel, muxProviderOptions, opts)
    );
  }

  private resolveAndCreateModelEffect(
    modelString: string,
    thinkingLevel: ThinkingLevel | undefined,
    muxProviderOptions?: MuxProviderOptions,
    opts?: Omit<CreateModelOptions, "routeContext">
  ): Effect.Effect<Result<ResolveAndCreateModelResult, SendMessageError>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    return Effect.gen(function* () {
      // Shadow check on the RAW prefix, BEFORE the first normalization: a custom
      // OpenAI-compatible provider can shadow a built-in gateway id (an upgraded
      // install may already have one named "coder"). normalizeToCanonical would
      // rewrite e.g. coder:openai/foo to openai:foo and silently route it
      // through the built-in machinery instead of the user's custom endpoint.
      // The equivalent guard in resolveGatewayModelString only protects callers
      // that pass raw strings.
      const providersConfigForShadowCheck =
        opts?.providersConfig ?? self.providersConfigStore.loadProvidersConfig() ?? {};
      const [rawProviderName] = parseModelString(modelString);
      const rawPrefixShadowedByCustomProvider =
        rawProviderName.length > 0 &&
        isCustomProviderConfig(providersConfigForShadowCheck[rawProviderName]);

      const explicitGateway = rawPrefixShadowedByCustomProvider
        ? undefined
        : getExplicitGatewayProvider(modelString);
      const canonicalModelString = rawPrefixShadowedByCustomProvider
        ? modelString
        : normalizeToCanonical(modelString);
      let effectiveModelString = canonicalModelString;
      const [canonicalProviderName, canonicalModelId] = parseModelString(canonicalModelString);

      // xAI Grok: swap between reasoning and non-reasoning variants based on thinking level.
      // An unset level preserves createModel's no-variant-selection behavior for headless callers.
      // xAI only supports full reasoning (no medium/low).
      if (
        thinkingLevel != null &&
        canonicalProviderName === "xai" &&
        canonicalModelId === "grok-4-1-fast"
      ) {
        const variant =
          thinkingLevel !== "off" ? "grok-4-1-fast-reasoning" : "grok-4-1-fast-non-reasoning";
        effectiveModelString = `xai:${variant}`;
      }

      // Coder selections resolve routes in two metadata-aware steps, because
      // name-based canonicalization misidentifies instances whose name and
      // type diverge ({name: "openai", type: "anthropic"}):
      // 1. The explicit gateway restore checks accessibility with the RAW
      //    instance-name gateway ID — the static toGatewayModelId
      //    reconstruction cannot restore instance-name prefixes
      //    (prod-anthropic) and would rebuild cross-typed names under the
      //    wrong origin.
      // 2. The FALLBACK identity (coder unavailable, or model excluded by the
      //    authoritative catalog) is seeded from the instance TYPE via
      //    provider metadata: an anthropic-typed instance falls back to
      //    direct Anthropic, not to whatever provider its name resembles.
      const rawCoderGatewayModelId =
        rawProviderName === "coder" && !rawPrefixShadowedByCustomProvider
          ? modelString.slice(modelString.indexOf(":") + 1)
          : null;
      const coderMetadataCanonical =
        rawCoderGatewayModelId != null
          ? resolveCoderGatewayMetadataModel(modelString, providersConfigForShadowCheck)
          : null;
      const routeSeedModelString = (() => {
        if (
          coderMetadataCanonical != null &&
          Object.hasOwn(
            PROVIDER_REGISTRY,
            coderMetadataCanonical.slice(0, coderMetadataCanonical.indexOf(":"))
          )
        ) {
          return coderMetadataCanonical;
        }
        if (rawCoderGatewayModelId != null) {
          const wire = resolveCoderWireCanonicalModel(
            rawCoderGatewayModelId,
            providersConfigForShadowCheck.coder as
              | { discoveredProviders?: unknown; additionalProviders?: unknown }
              | undefined
          );
          if (wire) {
            // Known but UNMAPPABLE instance (openai-compat fronts arbitrary
            // upstreams; vendor-less vercel IDs carry no catalog identity):
            // keep the raw gateway-scoped seed. A canonical-named cross-typed
            // instance ({name: "anthropic", type: "openai-compat"}) would
            // otherwise seed the name-derived anthropic:<model> identity and
            // silently fall back to direct Anthropic when Coder is
            // disconnected or the catalog rejects the model — the equivalent
            // custom-named instance (coder:llm-proxy/x) is rejected instead.
            return modelString;
          }
        }
        return canonicalModelString;
      })();

      const routeContext = self.resolveModelRoute(
        routeSeedModelString,
        providersConfigForShadowCheck
      );
      if (rawCoderGatewayModelId != null) {
        const { isGatewayModelAccessible } = createGatewayRouting(providersConfigForShadowCheck);
        const coderProviderRoutable = self.isProviderAvailableForRouting(
          "coder",
          providersConfigForShadowCheck
        );
        const coderModelAccessible = isGatewayModelAccessible("coder", rawCoderGatewayModelId);
        if (coderProviderRoutable && coderModelAccessible) {
          effectiveModelString = modelString;
        } else if (routeSeedModelString.startsWith("coder:")) {
          // The instance type has no distinct canonical fallback identity
          // (openai-compat and copilot front arbitrary upstreams; vendor-less
          // vercel IDs are unmappable), so falling away from the gateway is
          // never valid for this selection.
          if (coderProviderRoutable) {
            // The authoritative catalog / removedModels tombstone
            // conclusively rejected this gateway model. Feeding the rejected
            // coder: identity back into route resolution would land on the
            // last-resort direct Coder route and send the request through the
            // gateway anyway, bypassing the rejection.
            return Err({
              type: "model_not_available",
              provider: "coder",
              modelId: rawCoderGatewayModelId,
            });
          }
          // Coder disconnected/disabled: surface the coder route's own
          // unavailability directly. Letting routing continue would
          // name-canonicalize the selection (createModel re-resolves the
          // gateway string) and silently send e.g. {name: "anthropic",
          // type: "openai-compat"} to direct Anthropic when direct
          // credentials exist.
          return Err(
            isProviderDisabledInConfig(
              (providersConfigForShadowCheck.coder ?? {}) as { enabled?: unknown }
            )
              ? { type: "provider_disabled", provider: "coder" }
              : { type: "api_key_not_found", provider: "coder" }
          );
        } else {
          effectiveModelString = self.resolveGatewayModelString(
            routeSeedModelString,
            routeContext,
            undefined,
            providersConfigForShadowCheck
          );
        }
      } else {
        effectiveModelString = self.resolveGatewayModelString(
          effectiveModelString,
          routeContext,
          explicitGateway,
          providersConfigForShadowCheck
        );
      }

      // Custom providers own their canonical prefix (including shadowed
      // built-in ids); their requests are always direct, never gateway-routed.
      const canonicalCustomEntry = providersConfigForShadowCheck[canonicalProviderName];
      const canonicalIsCustomProvider = isCustomProviderConfig(canonicalCustomEntry);

      const [effectiveRouteProvider] = parseModelString(effectiveModelString);
      const routeProvider = Object.hasOwn(PROVIDER_REGISTRY, effectiveRouteProvider)
        ? (effectiveRouteProvider as ProviderName)
        : routeContext.routeProvider;

      // Wire-canonical provider for message preparation and options namespaces:
      // a Coder gateway request sends instance-type-shaped bytes (e.g.
      // Anthropic messages), so Anthropic-only reasoning transforms, PDF
      // sanitization, and namespace merging must key on the wire — keying them
      // on "coder" silently skips them. Derived from the EFFECTIVE route, not
      // the raw selection: instance metadata applies only when the request
      // actually goes through the Coder gateway. A cross-typed canonical name
      // (coder:openai/<model>, type anthropic) resolves to the Anthropic wire
      // while routed through Coder, but when the catalog gate rejects the
      // instance and routing falls back to direct OpenAI, the wire must be
      // OpenAI — Anthropic transforms against a direct OpenAI request would be
      // invalid. Shadowed prefixes keep the custom provider's identity.
      let wireProviderName = canonicalProviderName;
      let coderWire:
        | { origin: "anthropic" | "openai"; modelId: string; providerType: string }
        | undefined;
      if (
        effectiveRouteProvider === "coder" &&
        !isCustomProviderConfig(providersConfigForShadowCheck.coder)
      ) {
        const wire = resolveCoderWireCanonicalModel(
          effectiveModelString.slice(effectiveModelString.indexOf(":") + 1),
          providersConfigForShadowCheck.coder as
            | { discoveredProviders?: unknown; additionalProviders?: unknown }
            | undefined
        );
        if (wire) {
          wireProviderName = wire.origin;
          coderWire = wire;
        }
      } else if (
        rawCoderGatewayModelId != null &&
        routeSeedModelString !== canonicalModelString &&
        // Known-but-unmappable instances keep a raw coder:-scoped seed; its
        // name-canonical origin says nothing about the wire (the instance type
        // does), and the first branch already resolved the wire when the
        // request stayed on the coder route.
        !routeSeedModelString.startsWith("coder:")
      ) {
        // A Coder selection that fell back to its type-derived route: the wire
        // follows the fallback identity, not the name-based canonical string —
        // a cross-typed coder:openai/<claude> routed to direct Anthropic must
        // get Anthropic transforms. The seed can itself be gateway-scoped
        // (a bedrock-typed instance seeds bedrock:anthropic.<model>), so take
        // the seed's CANONICAL origin — the same identity a direct selection
        // of that seed would prepare with (bedrock → anthropic) — instead of
        // its prefix, which would skip Anthropic-specific transforms for the
        // Anthropic-shaped bytes behind the fallback route.
        const [seedOrigin] = parseModelString(normalizeToCanonical(routeSeedModelString));
        if (seedOrigin) {
          wireProviderName = seedOrigin;
        }
      }

      // Custom providers speak the wire their providerType selects: an
      // anthropic-messages provider sends Anthropic-shaped bytes, so Anthropic
      // reasoning transforms and options namespaces must key on the wire, not
      // the custom prefix (same rationale as the Coder-gateway remap above).
      // Must mirror resolveOptionsCanonicalModel so the extras-merge namespace
      // key matches what buildProviderOptions computes internally.
      if (canonicalIsCustomProvider) {
        const customWireOrigin = customProviderWireOrigin(canonicalCustomEntry.providerType);
        if (customWireOrigin) {
          wireProviderName = customWireOrigin;
        }
      }

      const modelResult = yield* self.createModelEffect(effectiveModelString, muxProviderOptions, {
        ...opts,
        routeContext,
        // ONE config snapshot for the whole resolve+create: the wire snapshot
        // above and the SDK model must come from the same providers.jsonc read,
        // or a concurrent instance-type change makes them describe different
        // wires.
        providersConfig: providersConfigForShadowCheck,
      });
      if (!modelResult.success) {
        return Err(modelResult.error);
      }

      // Selected-instance snapshot for raw coder: selections, resolved from
      // the same config read as routing — independent of the effective route,
      // so fallback-away requests can also pin the instance type.
      const coderSelectedInstance = (() => {
        if (rawCoderGatewayModelId == null) {
          return undefined;
        }
        const separator = rawCoderGatewayModelId.indexOf("/");
        if (separator <= 0) {
          return undefined;
        }
        const coderSection = providersConfigForShadowCheck.coder as
          | { discoveredProviders?: unknown; additionalProviders?: unknown }
          | undefined;
        return (
          resolveCoderGatewayProvider(
            rawCoderGatewayModelId.slice(0, separator),
            parseCoderGatewayProviders(coderSection?.discoveredProviders),
            parseCoderGatewayProviders(coderSection?.additionalProviders)
          ) ?? undefined
        );
      })();

      return Ok({
        model: modelResult.data,
        effectiveModelString,
        canonicalModelString,
        canonicalProviderName,
        canonicalModelId,
        wireProviderName,
        coderWire,
        coderSelectedInstance,
        // Custom adapters are direct routes: the raw custom id is not a
        // ProviderName, and leaking it as routeProvider makes downstream
        // namespace/format selection treat the request as a transforming
        // gateway (empty provider options, suppressed Anthropic headers).
        routeProvider: canonicalIsCustomProvider ? undefined : routeProvider,
      });
    });
  }

  private resolveModelRoute(
    canonicalModel: string,
    providersConfigSnapshot?: ProvidersConfig
  ): RouteContext {
    const config = this.config.loadConfigOrDefault();
    // resolveAndCreateModel passes its snapshot so route availability,
    // accessibility, the wire snapshot, and model creation all read one
    // providers.jsonc state (see createModel's providersConfig option).
    const providersConfig =
      providersConfigSnapshot ?? this.providersConfigStore.loadProvidersConfig() ?? {};
    const { isGatewayModelAccessible, resolveGatewayModelId } =
      createGatewayRouting(providersConfig);
    return resolveRoute(
      canonicalModel,
      config.routePriority ?? ["direct"],
      config.routeOverrides ?? {},
      (provider) => {
        if (!Object.hasOwn(PROVIDER_REGISTRY, provider)) {
          return false;
        }

        return this.isProviderAvailableForRouting(provider as ProviderName, providersConfig);
      },
      isGatewayModelAccessible,
      resolveGatewayModelId
    );
  }

  /**
   * The route-resolution preamble used by createModel, exposed so callers can
   * recompute the EFFECTIVE model string the factory dispatched on (from the
   * same providers-config snapshot). Needed for identity decisions such as
   * headless usage metadata: a coder: selection can fall away to a direct
   * provider when the gateway is unavailable, and identities derived from the
   * raw selection would then diverge from the model actually created.
   */
  resolveEffectiveModelString(
    modelString: string,
    routeContext?: RouteContext,
    providersConfig?: ProvidersConfig
  ): string {
    const explicitGateway = getExplicitGatewayProvider(modelString);
    return this.resolveGatewayModelString(
      modelString,
      routeContext,
      explicitGateway,
      providersConfig
    );
  }

  resolveGatewayModelString(
    modelString: string,
    modelKeyOrRouteContext?: string | RouteContext,
    explicitGateway?: ProviderName,
    providersConfigSnapshot?: ProvidersConfig
  ): string {
    // Same single-snapshot rule as resolveModelRoute: callers holding one
    // providers.jsonc read pass it so routing cannot diverge from it.
    const providersConfig =
      providersConfigSnapshot ?? this.providersConfigStore.loadProvidersConfig() ?? {};

    // Shadow check on the RAW prefix, BEFORE gateway canonicalization: a
    // custom provider can shadow a built-in gateway id
    // (an upgraded install may already have one named "coder"). Left to the
    // canonical check below, fromGatewayModelId would rewrite
    // coder:openai/foo to openai:foo first and silently route it through
    // the built-in machinery instead of the user's custom endpoint.
    const [rawProviderName] = parseModelString(modelString);
    if (rawProviderName && isCustomProviderConfig(providersConfig[rawProviderName])) {
      return modelString;
    }

    // Backend-authoritative routing avoids frontend localStorage races (issue #1769).
    const canonicalModelString = normalizeToCanonical(modelString);
    const [originProviderName, originModelId] = parseModelString(canonicalModelString);

    if (!originProviderName || !originModelId) {
      return canonicalModelString;
    }

    if (isCustomProviderConfig(providersConfig[originProviderName])) {
      // Manual providers.jsonc edits can shadow a built-in provider id. Custom providers
      // are direct-only, so keep the user's model pointed at the custom endpoint.
      return canonicalModelString;
    }

    if (!Object.hasOwn(PROVIDER_REGISTRY, originProviderName)) {
      return canonicalModelString;
    }

    const originProvider = originProviderName as ProviderName;
    const config = this.config.loadConfigOrDefault();
    const { isGatewayModelAccessible, resolveGatewayModelId } =
      createGatewayRouting(providersConfig);
    const routeContext =
      typeof modelKeyOrRouteContext === "object" && modelKeyOrRouteContext != null
        ? modelKeyOrRouteContext
        : resolveRoute(
            typeof modelKeyOrRouteContext === "string"
              ? normalizeToCanonical(modelKeyOrRouteContext)
              : canonicalModelString,
            config.routePriority ?? ["direct"],
            config.routeOverrides ?? {},
            (provider) => {
              if (!Object.hasOwn(PROVIDER_REGISTRY, provider)) {
                return false;
              }

              return this.isProviderAvailableForRouting(provider as ProviderName, providersConfig);
            },
            isGatewayModelAccessible,
            resolveGatewayModelId
          );

    // Preserve an explicit gateway prefix from the raw model string when that
    // gateway can still route the canonical origin. This keeps deliberate
    // gateway selections from being silently rewritten after canonicalization.
    if (
      explicitGateway != null &&
      this.isProviderAvailableForRouting(explicitGateway, providersConfig)
    ) {
      const explicitGatewayDefinition = PROVIDER_DEFINITIONS[explicitGateway];
      if (explicitGatewayDefinition.kind === "gateway") {
        const explicitGatewayRoutes = explicitGatewayDefinition.routes as readonly ProviderName[];
        // Authoritative-catalog gate: restoring the explicit gateway must
        // apply the same accessibility check as resolveRoute, or an explicit
        // coder:<origin>/<model> absent from the discovered catalog would be
        // sent to AI Bridge (and fail there) instead of using the fallback
        // route already resolved above.
        // The static rebuild is the literal explicit ID: only default-named
        // coder instances canonicalize (coder:anthropic/x), so it can never
        // land on a canonicalRoutes-mapped instance.
        const explicitGatewayModelId =
          explicitGatewayDefinition.toGatewayModelId?.(originProvider, originModelId) ??
          originModelId;
        if (
          explicitGatewayRoutes.includes(originProvider) &&
          isGatewayModelAccessible(explicitGateway, explicitGatewayModelId)
        ) {
          return `${explicitGateway}:${explicitGatewayModelId}`;
        }
      }
    }

    const resolvedRouteProvider = routeContext.routeProvider;
    if (
      resolvedRouteProvider === originProvider ||
      PROVIDER_DEFINITIONS[resolvedRouteProvider].kind !== "gateway"
    ) {
      return canonicalModelString;
    }

    // Same resolver resolveRoute used, so a Coder canonicalRoutes mapping
    // lands on its instance (anthropic:x -> coder:<mapped-instance>/x).
    const gatewayModelId = resolveGatewayModelId(
      resolvedRouteProvider,
      originProvider,
      originModelId
    );
    return gatewayModelId == null
      ? canonicalModelString
      : `${resolvedRouteProvider}:${gatewayModelId}`;
  }
}
