import { z } from "zod";

import { CUSTOM_PROVIDER_TYPES } from "@/common/utils/providers/customProviders";

import { ModelParametersByModelSchema } from "./modelParameters";
import { ProviderModelEntrySchema } from "./providerModelEntry";

export const CacheTtlSchema = z.enum(["5m", "1h"]);
/**
 * Anthropic request speed. No longer read: Fast mode is the pick of a chat, task or sub-agent
 * (see resolveAnthropicFastMode). Still parsed so configs written by earlier versions load.
 */
export const AnthropicSpeedSchema = z.enum(["standard", "fast"]);
// "ultrafast" is OpenAI's model-gated premium tier (DevDay 2026-09-29); requests for
// models without it drop the tier, as GPT-6.2 and GPT-6.3 Astra requests do for "flex"
// (see openaiModelSupportsServiceTier).
export const ServiceTierSchema = z.enum(["auto", "default", "flex", "priority", "ultrafast"]);
export type ServiceTier = z.infer<typeof ServiceTierSchema>;
// Fast mode remembers the tier it replaced, so toggling Fast off from Ultrafast restores it.
export const FastModePreviousServiceTierSchema = z.enum([
  "auto",
  "default",
  "flex",
  "ultrafast",
  "unset",
]);
export const XAIServiceTierSchema = z.enum(["default", "priority"]);
export type XAIServiceTier = z.infer<typeof XAIServiceTierSchema>;
export const XAIFastModePreviousServiceTierSchema = z.enum(["default", "unset"]);
export const CodexOauthDefaultAuthSchema = z.enum(["oauth", "apiKey"]);

export const BaseProviderConfigSchema = z
  .object({
    apiKey: z.string().optional(),
    apiKeyFile: z.string().optional(),
    baseUrl: z.string().optional(),
    baseURL: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    /** Header name that carries the workspace id on chat requests (see sessionHeader.ts). */
    sessionHeader: z.string().optional(),
    enabled: z.boolean().optional(),
    providerType: z.enum(CUSTOM_PROVIDER_TYPES).optional(),
    displayName: z.string().min(1).optional(),
    models: z.array(ProviderModelEntrySchema).optional(),
    modelParameters: ModelParametersByModelSchema.optional(),
  })
  .passthrough();

export const AnthropicProviderConfigSchema = BaseProviderConfigSchema.extend({
  cacheTtl: CacheTtlSchema.optional(),
  /**
   * Prompt-cache keep-warm on every Anthropic route, like `cacheTtl`: refresh a waiting chat's
   * cache shortly before it expires (see promptCacheKeepWarm.ts). Absent = on; only false is stored.
   */
  cacheKeepWarm: z.boolean().optional(),
  speed: AnthropicSpeedSchema.optional(),
});

export const OpenAIProviderConfigSchema = BaseProviderConfigSchema.extend({
  serviceTier: ServiceTierSchema.optional(),
  fastModePreviousServiceTier: FastModePreviousServiceTierSchema.optional(),
  organization: z.string().optional(),
  codexOauthDefaultAuth: CodexOauthDefaultAuthSchema.optional(),
  codexOauth: z.record(z.string(), z.unknown()).optional(),
  defaultModel: z.string().optional(),
  apiVersion: z.string().optional(),
  webSocketTransportEnabled: z.boolean().optional(),
  /** Offer Cyber (OpenAI Daybreak access program) in the thinking menu. Absent = off. */
  cyberModelEnabled: z.boolean().optional(),
});

export const BedrockProviderConfigSchema = BaseProviderConfigSchema.extend({
  region: z.string().optional(),
  profile: z.string().optional(),
  bearerToken: z.string().optional(),
  accessKeyId: z.string().optional(),
  secretAccessKey: z.string().optional(),
});

export const GoogleVertexProviderConfigSchema = BaseProviderConfigSchema.extend({
  project: z.string().optional(),
  location: z.string().optional(),
  /** Service-account JSON key file; unset uses Google Application Default Credentials. */
  keyFilename: z.string().optional(),
});

export const OpenRouterProviderConfigSchema = BaseProviderConfigSchema.extend({
  order: z.string().optional(),
  allow_fallbacks: z.boolean().optional(),
  only: z.array(z.string()).optional(),
  ignore: z.array(z.string()).optional(),
  require_parameters: z.boolean().optional(),
  data_collection: z.string().optional(),
  sort: z.string().optional(),
  quantizations: z.array(z.string()).optional(),
  // Static override for the per-workspace session key mux stamps on requests;
  // null disables session tagging entirely (nothing is sent).
  session_id: z.string().nullable().optional(),
});

export const XAIProviderConfigSchema = BaseProviderConfigSchema.extend({
  searchParameters: z.record(z.string(), z.unknown()).optional(),
  serviceTier: XAIServiceTierSchema.optional(),
  fastModePreviousServiceTier: XAIFastModePreviousServiceTierSchema.optional(),
});

export const CoderProviderConfigSchema = BaseProviderConfigSchema.extend({
  /** Coder deployment access URL (e.g. https://coder.example.com). */
  deploymentUrl: z.string().optional(),
  /** Stored Coder OAuth tokens + dynamic client registration (written by coderOauthService only). */
  coderOauth: z.record(z.string(), z.unknown()).optional(),
  /**
   * Model IDs discovered from the deployment's AI Bridge catalogs (written by
   * coderOauthService only). The authoritative-catalog marker for gateway
   * routing (see gatewayModelCatalog.ts): present = known. When absent, the
   * catalog is unknown (fail open), or partial when a refresh that loaded some
   * instances only kept their IDs in `staleDiscoveredModels`
   * (readCoderCatalogState).
   * Discovery never copies these into `models`; Settings offers them in an
   * "add model" dropdown so the user adds the few they want.
   */
  discoveredModels: z.array(z.string()).optional(),
  /**
   * Legacy routing tombstones: model IDs the user deleted from the model
   * list while discovery still merged the catalog into `models`. Deleting a
   * merged catalog model was the only way to route it directly, so routing
   * keeps honoring these (see gatewayModelCatalog.ts). Never written anymore;
   * re-adding a model under Settings → Models clears its tombstone
   * (ProviderService.applyCoderModelEdit).
   */
  removedModels: z.array(z.string()).optional(),
  /**
   * Marks that `models` holds only user-managed entries. Set by every
   * new-code writer of the section's model bookkeeping (catalog refresh —
   * conclusive or inconclusive —, login commit, disconnect, Settings → Models
   * edits) and by the one-shot startup migration
   * (coderOauthService.separateDiscoveredModelsOnce).
   * Before this flag existed, discovery merged the catalog into `models`.
   * Invariant that keeps explicit adds safe: a catalog marker
   * (`discoveredModels`/`staleDiscoveredModels`) WITHOUT this flag can only
   * have been written by old code, whose `models` list is a merge by
   * construction — so the migration strips catalog-derived plain entries
   * exactly once and can never strip an entry the user added afterwards.
   */
  discoveredModelsUnlisted: z.boolean().optional(),
  /**
   * AI Gateway provider instances discovered from the deployment (written by
   * coderOauthService only). `name` is the gateway route segment and model ID
   * prefix (coder:<name>/<model>); `type` decides the wire protocol (see
   * coderGatewayWireProtocol). Purely additive routing metadata — never a
   * gate: names absent here still resolve through additionalProviders and the
   * default name === type convention.
   */
  discoveredProviders: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  /**
   * User-managed gateway provider metadata, same shape as discoveredProviders
   * and consulted first. Escape hatch for custom-named provider instances on
   * deployments where the member cannot list providers (the providers API is
   * admin-only) and probing default names cannot find them.
   */
  additionalProviders: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  /**
   * User preference mapping a canonical provider (anthropic/openai/google) to
   * the compatible gateway instance that serves its native models when routing
   * picks Coder (see resolveCoderCanonicalRouteInstance). Login, refresh, and
   * disconnect never touch it.
   */
  canonicalRoutes: z.record(z.string(), z.string()).optional(),
  /**
   * Cross-process disconnect generation (monotonic counter, incremented by
   * coderOauthService.disconnect). Each login flow snapshots the persisted
   * value at start; a flow whose snapshot no longer matches at commit time —
   * in any Xum process sharing the file — refuses to commit, so an in-flight
   * login cannot silently reconnect a just-disconnected account. A counter,
   * not a wall-clock timestamp: clock skew/corrections must not let a
   * pre-disconnect flow commit or lock out post-disconnect logins.
   */
  coderDisconnectGeneration: z.number().optional(),
  /**
   * Cross-process catalog refresh generation (monotonic counter, incremented
   * by every catalog commit in coderOauthService.refreshBridgeModels). Each
   * refresh snapshots the persisted value before fetching; a refresh whose
   * snapshot no longer matches at commit time — in any Xum process sharing
   * the file — refuses to commit, so a slower refresh that captured an older
   * provider list can never overwrite a newer catalog. The in-process
   * catalogRefreshMutex orders only one process's refreshes; this counter
   * orders them across processes. A counter, not a wall-clock timestamp, for
   * the same clock-skew reasons as coderDisconnectGeneration.
   */
  coderCatalogGeneration: z.number().optional(),
});

export const GoogleProviderConfigSchema = BaseProviderConfigSchema;
export const DeepSeekProviderConfigSchema = BaseProviderConfigSchema;
export const MoonshotAIProviderConfigSchema = BaseProviderConfigSchema;
export const MetaProviderConfigSchema = BaseProviderConfigSchema;
export const ZaiProviderConfigSchema = BaseProviderConfigSchema;
export const OllamaProviderConfigSchema = BaseProviderConfigSchema;
export const GitHubCopilotProviderConfigSchema = BaseProviderConfigSchema;

export const ProvidersConfigSchema = z
  .object({
    anthropic: AnthropicProviderConfigSchema.optional(),
    openai: OpenAIProviderConfigSchema.optional(),
    bedrock: BedrockProviderConfigSchema.optional(),
    openrouter: OpenRouterProviderConfigSchema.optional(),
    xai: XAIProviderConfigSchema.optional(),
    meta: MetaProviderConfigSchema.optional(),
    google: GoogleProviderConfigSchema.optional(),
    "google-vertex": GoogleVertexProviderConfigSchema.optional(),
    deepseek: DeepSeekProviderConfigSchema.optional(),
    moonshotai: MoonshotAIProviderConfigSchema.optional(),
    zai: ZaiProviderConfigSchema.optional(),
    ollama: OllamaProviderConfigSchema.optional(),
    "github-copilot": GitHubCopilotProviderConfigSchema.optional(),
    coder: CoderProviderConfigSchema.optional(),
  })
  .catchall(BaseProviderConfigSchema);

export type BaseProviderConfig = z.infer<typeof BaseProviderConfigSchema>;
export type OpenAIProviderConfig = z.infer<typeof OpenAIProviderConfigSchema>;
export type BedrockProviderConfig = z.infer<typeof BedrockProviderConfigSchema>;
export type GoogleVertexProviderConfig = z.infer<typeof GoogleVertexProviderConfigSchema>;
export type CoderProviderConfig = z.infer<typeof CoderProviderConfigSchema>;

export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;
