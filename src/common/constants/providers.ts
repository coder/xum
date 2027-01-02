/**
 * Provider Definitions - Single source of truth for all provider metadata
 *
 * When adding a new provider:
 * 1. Add entry to PROVIDER_DEFINITIONS below
 * 2. Add SVG icon + import in src/browser/components/ProviderIcon.tsx
 * 3. If provider needs custom logic, add handler in aiService.ts
 *    (simple providers using standard pattern are handled automatically)
 *
 * Simple providers (requiresApiKey + standard factory pattern) need NO aiService.ts changes.
 */

import type { OpenAIProviderSettings } from "@ai-sdk/openai";
import type { OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import { META_API_BASE_URL, TRUSTEDROUTER_API_BASE_URL } from "@/constants/modelDiscovery";
import { normalizeOpenAICompatibleBaseURL } from "@/common/utils/providers/baseUrl";

/**
 * Union type of all supported provider names
 */
export type ProviderName =
  | "anthropic"
  | "openai"
  | "google"
  | "google-vertex"
  | "xai"
  | "meta"
  | "deepseek"
  | "moonshotai"
  | "zai"
  | "openrouter"
  | "trustedrouter"
  | "github-copilot"
  | "coder"
  | "bedrock"
  | "ollama";

interface ProviderDefinition {
  /** Display name for UI (proper casing) */
  displayName: string;
  /** Dynamic import function for lazy loading */
  import: () => Promise<unknown>;
  /** Name of the factory function exported by the package */
  factoryName: string;
  /** Whether provider requires an API key (false for local services like Ollama) */
  requiresApiKey: boolean;
  /** Provider category for routing behavior */
  kind: "direct" | "gateway" | "local";
  /** Gateways only: which direct providers this gateway routes to */
  routes?: ProviderName[];
  /** Transform canonical model identity into a gateway-specific model ID */
  toGatewayModelId?: (origin: string, modelId: string) => string;
  /** Parse a gateway-specific model ID back into canonical model identity */
  fromGatewayModelId?: (gatewayModelId: string) => { origin: string; modelId: string } | null;
  /** True when gateway is a transparent proxy and preserves canonical identity */
  passthrough?: boolean;
}

const toSlashSeparatedGatewayModelId = (origin: string, modelId: string): string =>
  `${origin}/${modelId}`;

const fromSlashSeparatedGatewayModelId = (
  gatewayModelId: string
): { origin: string; modelId: string } | null => {
  const separatorIndex = gatewayModelId.indexOf("/");
  // Reject leading/trailing separators: an empty origin or model id would
  // otherwise canonicalize to invalid ":model" / "origin:" identities.
  if (separatorIndex <= 0 || separatorIndex === gatewayModelId.length - 1) {
    return null;
  }

  return {
    origin: gatewayModelId.slice(0, separatorIndex),
    modelId: gatewayModelId.slice(separatorIndex + 1),
  };
};

// TrustedRouter's names for the vendors and models that Xum names differently.
const toTrustedRouterModelId = (origin: string, modelId: string): string => {
  switch (origin) {
    case "anthropic":
      // claude-opus-5-6 is claude-opus-5.6 there; a snapshot date is no minor version.
      return `anthropic/${modelId.replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?!\d)/, "$1.$2")}`;
    case "xai":
      return `x-ai/${modelId.replace(/^grok-4-1-fast/, "grok-4.1-fast")}`;
    case "zai":
      return `z-ai/${modelId}`;
    case "meta":
      return `meta/${modelId === "muse-wonder-1.0" ? "muse-wonder" : modelId}`;
    default:
      return toSlashSeparatedGatewayModelId(origin, modelId);
  }
};

const fromTrustedRouterModelId = (
  gatewayModelId: string
): { origin: string; modelId: string } | null => {
  const parsed = fromSlashSeparatedGatewayModelId(gatewayModelId);
  switch (parsed?.origin) {
    case "anthropic":
      return {
        origin: "anthropic",
        modelId: parsed.modelId.replace(/^(claude-[a-z]+-\d+)\.(\d{1,2})(?!\d)/, "$1-$2"),
      };
    case "x-ai":
      return { origin: "xai", modelId: parsed.modelId.replace(/^grok-4\.1-fast/, "grok-4-1-fast") };
    case "z-ai":
      return { origin: "zai", modelId: parsed.modelId };
    case "meta":
      return {
        origin: "meta",
        modelId: parsed.modelId === "muse-wonder" ? "muse-wonder-1.0" : parsed.modelId,
      };
    default:
      return parsed;
  }
};

// Coder gateway route origins that carry canonical identity: only these
// DEFAULT-NAMED instances canonicalize (coder:anthropic/x ≙ anthropic:x).
// Every other instance name — custom names (prod-anthropic), non-canonical
// types (openai-compat), and instances named after other direct providers
// (google) — must stay gateway-scoped: rewriting coder:google/x to google:x
// would route the request to the DIRECT provider, silently bypassing the
// gateway the user explicitly selected (or failing without direct
// credentials), because this static route table cannot restore
// instance-name prefixes.
const CODER_CANONICAL_GATEWAY_ROUTES: ProviderName[] = ["anthropic", "openai"];

const fromCoderGatewayModelId = (
  gatewayModelId: string
): { origin: string; modelId: string } | null => {
  const parsed = fromSlashSeparatedGatewayModelId(gatewayModelId);
  return parsed != null &&
    (CODER_CANONICAL_GATEWAY_ROUTES as readonly string[]).includes(parsed.origin)
    ? parsed
    : null;
};

const fromDotSeparatedGatewayModelId = (
  gatewayModelId: string
): { origin: string; modelId: string } | null => {
  const separatorIndex = gatewayModelId.indexOf(".");
  // Reject leading/trailing separators (empty origin or model id) — see
  // fromSlashSeparatedGatewayModelId.
  if (separatorIndex <= 0 || separatorIndex === gatewayModelId.length - 1) {
    return null;
  }

  return {
    origin: gatewayModelId.slice(0, separatorIndex),
    modelId: gatewayModelId.slice(separatorIndex + 1),
  };
};

// Order determines display order in UI (Settings, model selectors, etc.)
export const PROVIDER_DEFINITIONS = {
  anthropic: {
    displayName: "Anthropic",
    import: () => import("@ai-sdk/anthropic"),
    factoryName: "createAnthropic",
    requiresApiKey: true,
    kind: "direct",
  },
  openai: {
    displayName: "OpenAI",
    import: () => import("@ai-sdk/openai"),
    factoryName: "createOpenAI",
    requiresApiKey: true,
    kind: "direct",
  },
  google: {
    displayName: "Google",
    import: () => import("@ai-sdk/google"),
    factoryName: "createGoogleGenerativeAI",
    requiresApiKey: true,
    kind: "direct",
  },
  "google-vertex": {
    displayName: "Google Vertex AI",
    // Node-only; browser bundles alias it to src/common/mocks/googleVertexStub.ts.
    import: () => import("@ai-sdk/google-vertex"),
    factoryName: "createVertex",
    requiresApiKey: false, // Google ADC by default; an API key selects express mode
    kind: "direct",
  },
  xai: {
    displayName: "xAI",
    import: () => import("@ai-sdk/xai"),
    factoryName: "createXai",
    requiresApiKey: true,
    kind: "direct",
  },
  meta: {
    displayName: "Meta",
    // Adapt the endpoint, not the SDK namespace: encrypted reasoning uses the
    // existing openai persistence/replay path without inheriting OpenAI settings.
    import: () =>
      import("@ai-sdk/openai").then(({ createOpenAI }) => ({
        createMeta: (config: OpenAIProviderSettings) =>
          createOpenAI({
            ...config,
            baseURL: normalizeOpenAICompatibleBaseURL(config.baseURL ?? META_API_BASE_URL),
          }),
      })),
    factoryName: "createMeta",
    requiresApiKey: true,
    kind: "direct",
  },
  deepseek: {
    displayName: "DeepSeek",
    import: () => import("@ai-sdk/deepseek"),
    factoryName: "createDeepSeek",
    requiresApiKey: true,
    kind: "direct",
  },
  moonshotai: {
    displayName: "Moonshot AI",
    import: () => import("@ai-sdk/moonshotai"),
    factoryName: "createMoonshotAI",
    requiresApiKey: true,
    kind: "direct",
  },
  zai: {
    displayName: "Z.ai",
    import: () => import("@ai-sdk/zai"),
    factoryName: "createZai",
    requiresApiKey: true,
    kind: "direct",
  },
  openrouter: {
    displayName: "OpenRouter",
    import: () => import("@openrouter/ai-sdk-provider"),
    factoryName: "createOpenRouter",
    requiresApiKey: true,
    kind: "gateway",
    // OpenRouter uses the hyphenated vendor slug "z-ai", so direct "zai" routing is not inferred.
    routes: ["anthropic", "openai", "google", "xai", "deepseek", "moonshotai"],
    passthrough: false,
    toGatewayModelId: toSlashSeparatedGatewayModelId,
    fromGatewayModelId: fromSlashSeparatedGatewayModelId,
  },
  trustedrouter: {
    displayName: "TrustedRouter",
    import: () =>
      import("@ai-sdk/openai-compatible").then(({ createOpenAICompatible }) => ({
        createTrustedRouter: (config: Partial<OpenAICompatibleProviderSettings>) =>
          createOpenAICompatible({
            ...config,
            name: "trustedrouter",
            baseURL: normalizeOpenAICompatibleBaseURL(config.baseURL ?? TRUSTEDROUTER_API_BASE_URL),
            // Streams carry token counts only on request; Costs needs them.
            includeUsage: true,
          }),
      })),
    factoryName: "createTrustedRouter",
    requiresApiKey: true,
    kind: "gateway",
    routes: ["anthropic", "openai", "google", "xai", "meta", "deepseek", "moonshotai", "zai"],
    passthrough: false,
    toGatewayModelId: toTrustedRouterModelId,
    fromGatewayModelId: fromTrustedRouterModelId,
  },
  "github-copilot": {
    displayName: "GitHub Copilot",
    import: () => import("@ai-sdk/openai-compatible"),
    factoryName: "createOpenAICompatible",
    requiresApiKey: true,
    kind: "gateway",
    routes: ["openai", "anthropic", "google"],
    passthrough: false,
    // Copilot's OpenAI-compatible API accepts raw upstream model IDs for routed OpenAI traffic.
    // Intentionally omit fromGatewayModelId: github-copilot:* model strings are canonical identities
    // with Copilot-specific pricing/capabilities, including non-OpenAI families like Claude.
    toGatewayModelId: (_origin, modelId) => modelId,
  },
  coder: {
    displayName: "Coder",
    // Nominal import only: the model factory branches per provider instance
    // (wire protocol derived from the instance's type) because Coder's AI
    // Gateway exposes per-instance endpoints.
    import: () => import("@ai-sdk/openai"),
    factoryName: "createOpenAI",
    requiresApiKey: false, // Uses "Login with Coder" OAuth tokens
    kind: "gateway",
    routes: CODER_CANONICAL_GATEWAY_ROUTES,
    // The AI Gateway is a transparent proxy to the configured upstreams, so
    // canonical model identity (and providerOptions namespaces) are preserved.
    passthrough: true,
    toGatewayModelId: toSlashSeparatedGatewayModelId,
    fromGatewayModelId: fromCoderGatewayModelId,
  },
  bedrock: {
    displayName: "Bedrock",
    import: () => import("@ai-sdk/amazon-bedrock"),
    factoryName: "createAmazonBedrock",
    requiresApiKey: false, // Uses AWS credential chain
    kind: "gateway",
    routes: ["anthropic"],
    passthrough: false,
    // Bedrock model IDs use dot-separated vendor.model notation.
    toGatewayModelId: (origin, modelId) => `${origin}.${modelId}`,
    fromGatewayModelId: fromDotSeparatedGatewayModelId,
  },
  ollama: {
    displayName: "Ollama",
    import: () => import("ollama-ai-provider-v2"),
    factoryName: "createOllama",
    requiresApiKey: false, // Local service
    kind: "local",
  },
} as const satisfies Record<ProviderName, ProviderDefinition>;

/** Vertex serves Gemini 3.x from the global endpoint, so it is the default location. */
export const GOOGLE_VERTEX_DEFAULT_LOCATION = "global";

export const GATEWAY_PROVIDERS = Object.entries(PROVIDER_DEFINITIONS)
  .filter(([, def]) => def.kind === "gateway")
  .map(([name]) => name as ProviderName);

/**
 * Array of all supported provider names (for UI lists, iteration, etc.)
 */
export const SUPPORTED_PROVIDERS = Object.keys(PROVIDER_DEFINITIONS) as ProviderName[];

/**
 * Display names for providers (proper casing for UI)
 * Derived from PROVIDER_DEFINITIONS - do not edit directly
 */
export const PROVIDER_DISPLAY_NAMES: Record<ProviderName, string> = Object.fromEntries(
  Object.entries(PROVIDER_DEFINITIONS).map(([key, def]) => [key, def.displayName])
) as Record<ProviderName, string>;

/**
 * Legacy registry for backward compatibility with aiService.ts
 * Maps provider names to their import functions
 */
export const PROVIDER_REGISTRY = Object.fromEntries(
  Object.entries(PROVIDER_DEFINITIONS).map(([key, def]) => [key, def.import])
) as { [K in ProviderName]: (typeof PROVIDER_DEFINITIONS)[K]["import"] };

/**
 * Type guard to check if a string is a valid provider name
 */
export function isValidProvider(provider: string): provider is ProviderName {
  // Own-property check: `in` also matches inherited Object.prototype keys such as
  // "toString", "constructor", and "__proto__".
  return Object.hasOwn(PROVIDER_REGISTRY, provider);
}
