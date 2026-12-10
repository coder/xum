/**
 * Anthropic Fast mode: `speed: "fast"` on the Messages API for up to 2.5x output
 * tokens/sec at premium pricing. Claude Fable 5.2, Claude Mythos 5.2 and Claude Opus 5.5
 * have it; Claude Opus 5 has it in research preview (waitlist), the one model that still
 * needs the `fast-mode-2026-02-01` beta header. @ai-sdk/anthropic adds that header to every
 * request with `providerOptions.anthropic.speed === "fast"`. Anthropic removed it from
 * Opus 4.8 on 2026-11-30 (see anthropicSupportsFastMode).
 *
 * Which endpoints accept it keeps changing: the Claude API, then Claude on Google Cloud, then
 * Microsoft Foundry (through `-fast` model IDs rather than `speed`), and still not Amazon
 * Bedrock. Xum therefore does not judge the endpoint: it sends the chat's pick on every
 * Anthropic-wire route, an endpoint without Fast mode rejects the request (whose error then
 * carries FAST_MODE_REJECTED_HINT, streamErrors.ts), and the response's `usage.speed` decides the bill
 * (serviceTierPricing.ts), so an endpoint that ignores `speed` bills Standard.
 *
 * Sources: https://platform.claude.com/docs/en/build-with-claude/fast-mode and
 * https://claude.com/changelog?feature=fast-mode (fetched 2026-12-10).
 */
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { resolveCoderWireCanonicalModel } from "@/common/constants/coderOAuth";
import { stripModelProviderPrefixes } from "@/common/types/thinking";
import { normalizeToCanonical } from "@/common/utils/ai/models";
import { resolveProviderOptionsRoute } from "@/common/utils/ai/openaiProviderOptionsAvailability";
import { resolveCoderGatewayMetadataModel } from "@/common/utils/providers/coderGatewayMetadata";
import { isCustomProviderConfig } from "@/common/utils/providers/customProviders";
import { resolveCoderRouteGatewayModelId } from "@/common/utils/providers/gatewayModelCatalog";
import { resolveModelForMetadata } from "@/common/utils/providers/modelEntries";

/**
 * Models Anthropic documents for Fast mode. Kept as an explicit list: Opus 4.7
 * rejects `speed: "fast"` and Opus 4.6 silently runs (and bills) at standard
 * speed, so a version-range matcher would expose a toggle that errors or lies.
 * Dated snapshots of the listed models are accepted. Fable 5.2 and Mythos 5.2
 * support it; earlier Fable/Mythos models do not. Opus 4.8 is left out: Anthropic
 * removes its Fast mode on 2026-11-30 and then rejects `speed: "fast"` for it, so
 * Xum stops offering it now instead of erroring from that date.
 */
export function anthropicSupportsFastMode(modelString: string): boolean {
  return /^claude-(?:opus-(?:5|5-5)|fable-5-2|mythos-5-2)(?:-\d{8})?$/.test(
    stripModelProviderPrefixes(modelString)
  );
}

/** True when the base URL is the first-party Claude API host. */
export function isFirstPartyAnthropicBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === "api.anthropic.com";
  } catch {
    return false;
  }
}

export interface AnthropicFastModeAvailability {
  /** Settings-resolved route for the canonical model ("direct" = no gateway). */
  resolvedRouteProvider?: string | null;
  /** Providers config for explicit gateway and beta-feature detection. */
  providersConfig?: ProvidersConfigMap | null;
}

/**
 * Whether Xum offers and sends Fast mode for this model on this route: the request is built by
 * @ai-sdk/anthropic (the only SDK here that sends `speed`), the model has Fast mode, and the
 * user has not turned Anthropic beta features off. The endpoint itself is not judged (see the
 * module comment): a base URL proxy, a custom provider or a Coder instance answers for its
 * own upstream.
 */
export function anthropicFastModeAvailable(
  modelString: string,
  options?: AnthropicFastModeAvailability
): boolean {
  const providersConfig = options?.providersConfig;
  // A config without this preference's write target must not expose Fast or
  // inject a hidden saved speed.
  if (providersConfig != null && providersConfig.anthropic == null) return false;
  // The SDK sends the fast-mode beta header with every Fast request, and turning beta
  // features off (as ZDR setups do) must keep every beta header off the wire.
  if (providersConfig?.anthropic?.disableBetaFeatures === true) return false;

  const capabilityModel = anthropicWireCapabilityModel(modelString, options);
  return capabilityModel != null && anthropicSupportsFastMode(capabilityModel);
}

/**
 * The Claude model a route reaches when Xum builds its request with @ai-sdk/anthropic, or null
 * when the route speaks another wire (OpenRouter, Vercel, Bedrock and Copilot use their own
 * SDKs; an OpenAI-shaped custom provider or Coder instance has no `speed`). Mapped aliases
 * (e.g. anthropic:team-opus -> claude-opus-5-5) resolve to their target.
 */
function anthropicWireCapabilityModel(
  modelString: string,
  options: AnthropicFastModeAvailability | undefined
): string | null {
  const providersConfig = options?.providersConfig ?? null;
  const separator = modelString.indexOf(":");
  const custom = separator > 0 ? providersConfig?.[modelString.slice(0, separator)] : undefined;
  if (isCustomProviderConfig(custom)) {
    return custom.providerType === "anthropic-messages"
      ? customAnthropicCapabilityModel(modelString, providersConfig)
      : null;
  }

  const route = resolveProviderOptionsRoute(modelString, options);
  if (route === "coder") return coderAnthropicCapabilityModel(modelString, providersConfig);
  if (route !== "direct") return null;

  const normalized = normalizeToCanonical(modelString);
  return normalized.startsWith("anthropic:")
    ? resolveModelForMetadata(normalized, providersConfig)
    : null;
}

/** A custom anthropic-messages provider's model: its mapping, else the Claude ID it names. */
function customAnthropicCapabilityModel(
  modelString: string,
  providersConfig: ProvidersConfigMap | null
): string {
  const mapped = resolveModelForMetadata(modelString, providersConfig);
  if (mapped !== modelString) return mapped;
  return `anthropic:${modelString.slice(modelString.indexOf(":") + 1)}`;
}

/** The Claude model behind a Coder route, or null when its instance does not speak Anthropic. */
function coderAnthropicCapabilityModel(
  modelString: string,
  providersConfig: ProvidersConfigMap | null
): string | null {
  if (isCustomProviderConfig(providersConfig?.coder)) return null;
  const gatewayModelId = resolveCoderRouteGatewayModelId(modelString, providersConfig);
  if (gatewayModelId == null) return null;
  const wire = resolveCoderWireCanonicalModel(
    gatewayModelId,
    providersConfig?.coder as
      | { discoveredProviders?: unknown; additionalProviders?: unknown }
      | undefined
  );
  if (wire?.origin !== "anthropic") return null;
  if (!modelString.startsWith("coder:")) {
    return resolveModelForMetadata(normalizeToCanonical(modelString), providersConfig);
  }
  return (
    resolveCoderGatewayMetadataModel(modelString, providersConfig) ?? `anthropic:${wire.modelId}`
  );
}
