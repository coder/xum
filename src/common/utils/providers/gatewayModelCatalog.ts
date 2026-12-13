import {
  bedrockOpenAIModelId,
  resolveCoderCanonicalRouteInstance,
} from "@/common/constants/coderOAuth";
import { isValidProvider, PROVIDER_DEFINITIONS } from "@/common/constants/providers";
import type { ProviderModelEntry } from "@/common/orpc/types";
import type { GatewayModelIdResolver } from "@/common/routing/types";

import { normalizeToCanonical } from "@/common/utils/ai/models";
import { normalizeCopilotModelId } from "@/common/utils/copilot/modelRouting";
import { maybeGetProviderModelEntryId } from "@/common/utils/providers/modelEntries";

export function isProviderModelAccessibleFromAuthoritativeCatalog(
  provider: string,
  modelId: string,
  models: ProviderModelEntry[] | undefined,
  // Coder-only: the AI Bridge catalog discovered at login. It is the
  // authoritative accessible set; `models` can only widen it.
  discoveredModels: string[] | undefined,
  // Coder-only: durable user removals (see applyCoderModelEdit). Checked
  // before every other branch — including the unknown-catalog fail-open —
  // because an explicit removal must hold even while discovery is pending
  // or failed, or routePriority could route the removed model through Coder
  // instead of the user's configured fallback.
  removedModels?: string[],
  // Coder-only: the catalog loaded for some gateway instances only
  // (readCoderCatalogState). An instance with no listed model is then
  // unknown and fails open, so a failing instance cannot block its models (#5659).
  catalogPartial?: boolean
): boolean {
  // Coder routing is gated on the discovered AI Bridge catalog: the bridge
  // only serves models its upstreams expose, so routing any other model
  // through Coder would fail at the bridge instead of falling back to a
  // configured direct provider. A present `discoveredModels` (including an
  // empty one) marks the catalog as known and is the accessible set; `models`
  // entries stay routable too (manual additions are not in the catalog), but
  // a catalog model needs no `models` row. A MISSING `discoveredModels` means
  // the catalog is unknown (login clears it and discovery is pending, or
  // discovery failed transiently and was not persisted): stay permissive so a
  // temporary /models outage cannot strand routing until the next login.
  if (provider === "coder") {
    if (removedModels?.includes(modelId)) {
      return false;
    }
    if (!Array.isArray(discoveredModels)) {
      return true;
    }
    if (coderCatalogAdmitsModel(discoveredModels, catalogPartial === true, modelId)) {
      return true;
    }
    // providers.jsonc is hand-editable JSON: a non-array `models` must not throw here.
    return (
      Array.isArray(models) &&
      models.some((entry) => maybeGetProviderModelEntryId(entry) === modelId)
    );
  }

  // Most provider config model lists are user-managed custom entries, not exhaustive
  // server catalogs. GitHub Copilot is the other exception because OAuth refresh
  // stores the full model catalog returned by Copilot's /models endpoint.
  if (provider !== "github-copilot") {
    return true;
  }

  if (!Array.isArray(models) || models.length === 0) {
    return true;
  }

  const normalizedModelId = normalizeCopilotModelId(modelId);
  let foundValidEntry = false;
  for (const entry of models) {
    const configuredModelId = maybeGetProviderModelEntryId(entry);
    if (configuredModelId == null) {
      continue;
    }

    foundValidEntry = true;
    if (normalizeCopilotModelId(configuredModelId) === normalizedModelId) {
      return true;
    }
  }

  return !foundValidEntry;
}

export function isGatewayModelAccessibleFromAuthoritativeCatalog(
  gateway: string,
  modelId: string,
  models: ProviderModelEntry[] | undefined,
  discoveredModels: string[] | undefined,
  removedModels?: string[],
  catalogPartial?: boolean
): boolean {
  return isProviderModelAccessibleFromAuthoritativeCatalog(
    gateway,
    modelId,
    models,
    discoveredModels,
    removedModels,
    catalogPartial
  );
}

/** The Coder catalog markers, as the frontend's ProviderConfigInfo or raw providers.jsonc. */
export interface CoderCatalogSection {
  discoveredModels?: unknown;
  catalogPartial?: unknown;
  staleDiscoveredModels?: unknown;
}

/**
 * Reads the Coder catalog that gates routing through Coder. `models` is undefined while the
 * catalog is unknown. When a refresh loads some instances only (#5659), providers.jsonc has no
 * `discoveredModels` and keeps the loaded and carried-forward IDs in `staleDiscoveredModels`:
 * that list is then the catalog, and it is `partial`.
 */
export function readCoderCatalogState(section: CoderCatalogSection | null | undefined): {
  models: string[] | undefined;
  partial: boolean;
} {
  const config = section ?? {};
  const models = toStringArray(config.discoveredModels);
  if (models !== undefined) {
    return { models, partial: config.catalogPartial === true };
  }
  const carried = toStringArray(config.staleDiscoveredModels) ?? [];
  return carried.length > 0
    ? { models: carried, partial: true }
    : { models: undefined, partial: false };
}

interface GatewayRoutingProviderEntry extends CoderCatalogSection {
  models?: unknown;
  removedModels?: unknown;
  canonicalRoutes?: unknown;
  discoveredProviders?: unknown;
  additionalProviders?: unknown;
}

type GatewayRoutingConfig = Readonly<
  Record<string, GatewayRoutingProviderEntry | undefined>
> | null;

export interface GatewayRouting {
  /** Authoritative-catalog gate for a gateway-scoped model ID. */
  isGatewayModelAccessible: (gateway: string, gatewayModelId: string) => boolean;
  /** Which gateway model ID serves a routed canonical model (see GatewayModelIdResolver). */
  resolveGatewayModelId: GatewayModelIdResolver;
}

function toStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;
}

function resolveCoderGatewayModelId(
  coderConfig: GatewayRoutingProviderEntry | undefined,
  origin: string,
  originModelId: string
): string | null {
  const instance = resolveCoderCanonicalRouteInstance(origin, coderConfig);
  if (!instance) return null;
  const modelId =
    instance.type === "bedrock" && bedrockOpenAIModelId(originModelId) == null
      ? `openai.${originModelId}`
      : originModelId;
  return `${instance.name}/${modelId}`;
}

/**
 * Config-derived gateway routing inputs for resolveRoute/isModelAvailable/
 * availableRoutes, shared by the browser (ProvidersConfigMap) and the backend
 * (raw providers.jsonc) so both make identical routing decisions. Bundled so a
 * caller cannot apply the Coder catalog gate without the canonicalRoutes
 * mapping (or vice versa).
 */
export function createGatewayRouting(providersConfig: GatewayRoutingConfig): GatewayRouting {
  const coderConfig = providersConfig?.coder;
  // Coder-only keys: validated once because hand-edited providers.jsonc can
  // hold any shape.
  const coderCatalog = readCoderCatalogState(coderConfig);
  const coderRemovedModels = toStringArray(coderConfig?.removedModels);
  return {
    isGatewayModelAccessible: (gateway, gatewayModelId) => {
      const models = providersConfig?.[gateway]?.models;
      return isGatewayModelAccessibleFromAuthoritativeCatalog(
        gateway,
        gatewayModelId,
        Array.isArray(models) ? models : undefined,
        gateway === "coder" ? coderCatalog.models : undefined,
        gateway === "coder" ? coderRemovedModels : undefined,
        gateway === "coder" && coderCatalog.partial
      );
    },
    resolveGatewayModelId: (gateway, origin, originModelId) => {
      if (gateway === "coder") {
        return resolveCoderGatewayModelId(coderConfig, origin, originModelId);
      }
      if (!isValidProvider(gateway)) {
        return null;
      }
      const definition = PROVIDER_DEFINITIONS[gateway];
      if (
        definition.kind !== "gateway" ||
        !(definition.routes as readonly string[]).includes(origin)
      ) {
        return null;
      }
      return definition.toGatewayModelId(origin, originModelId);
    },
  };
}

/**
 * The Coder gateway model ID a selection reaches when its route is Coder: an
 * explicit coder:<instance>/<model> stays literal, a canonical model goes to
 * the instance canonicalRoutes selects. Null when Coder cannot serve it.
 */
export function resolveCoderRouteGatewayModelId(
  modelString: string,
  providersConfig: GatewayRoutingConfig
): string | null {
  if (modelString.startsWith("coder:")) {
    return modelString.slice("coder:".length);
  }
  const canonical = normalizeToCanonical(modelString);
  const colonIndex = canonical.indexOf(":");
  if (colonIndex <= 0) {
    return null;
  }
  return resolveCoderGatewayModelId(
    providersConfig?.coder,
    canonical.slice(0, colonIndex),
    canonical.slice(colonIndex + 1)
  );
}

/**
 * Whether a loaded Coder catalog lets the model through: the catalog lists it, or the catalog is
 * partial and lists no model of the model's gateway instance, whose own catalog is then unknown.
 */
function coderCatalogAdmitsModel(
  discoveredModels: string[],
  partial: boolean,
  modelId: string
): boolean {
  if (coderCatalogListsModel(discoveredModels, modelId)) {
    return true;
  }
  const instancePrefix = `${modelId.split("/", 1)[0]}/`;
  return partial && !discoveredModels.some((id) => id.startsWith(instancePrefix));
}

/**
 * Whether a loaded Coder catalog lists the model: its exact id, a dated snapshot of it, or the
 * Google `models/` form. Removals are checked by the caller, exactly.
 */
function coderCatalogListsModel(discoveredModels: string[], modelId: string): boolean {
  if (discoveredModels.includes(modelId)) {
    return true;
  }
  if (claudeSnapshotListed(discoveredModels, modelId)) {
    return true;
  }
  // Google catalogs list `models/<id>` while native selections and the
  // gateway use the bare id; without this a loaded catalog would reject
  // every mapped Gemini route.
  const separatorIndex = modelId.indexOf("/");
  if (
    separatorIndex > 0 &&
    discoveredModels.includes(
      `${modelId.slice(0, separatorIndex)}/models/${modelId.slice(separatorIndex + 1)}`
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Anthropic-type gateways list only dated Claude snapshots (`claude-haiku-4-5-20251001`) while
 * built-in models send the undated id (#5660), which Anthropic serves as an alias. So a dated
 * Claude entry satisfies its undated id. Other model families get no such alias: an
 * OpenAI-compatible upstream need not serve an undated id it never listed. Tombstones stay exact,
 * as for the Gemini alias: only the undated id's own removal (checked by the caller) hides it.
 */
function claudeSnapshotListed(discoveredModels: string[], modelId: string): boolean {
  if (!modelId.slice(modelId.indexOf("/") + 1).startsWith("claude-")) return false;
  return discoveredModels.some(
    (id) =>
      id.length === modelId.length + 9 &&
      id.startsWith(`${modelId}-`) &&
      /^\d{8}$/.test(id.slice(modelId.length + 1))
  );
}
