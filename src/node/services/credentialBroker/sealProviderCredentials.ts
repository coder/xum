import { isDeepStrictEqual } from "node:util";
import type { BaseProviderConfig } from "@/common/config/schemas/providersConfig";
import { MODEL_DISCOVERY_BASE_URLS } from "@/constants/modelDiscovery";
import { resolveConfigBaseUrl } from "@/common/utils/providers/baseUrl";
import { getErrorMessage } from "@/common/utils/errors";
import {
  isCredentialPlaceholder,
  listSecretSlots,
  withSecretSlot,
  type SecretSlot,
} from "@/node/config/credentialRefs";
import type { FileLeaseManager } from "@/node/config/fileLeaseManager";
import type { ProvidersConfig, ProvidersConfigStore } from "@/node/config/providersConfigStore";
import { log } from "@/node/services/log";
import { PROVIDER_ENV_VARS } from "@/node/utils/providerRequirements";
import type { BrokerStatus, CredentialBroker } from "./credentialBroker";

export interface SealResult {
  status: BrokerStatus;
  /** Credentials that moved into the broker in this run. */
  sealed: number;
  /** Credentials that stay in providers.jsonc, with the reason. */
  kept: Array<{ provider: string; field: string; reason: string }>;
}

interface Moved {
  provider: string;
  slot: SecretSlot;
  id: string;
}

/** The servers that get a provider's credential now, so an upgrade keeps each request working. */
export function credentialOrigins(
  provider: string,
  section: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const configured = resolveConfigBaseUrl(section);
  const names = PROVIDER_ENV_VARS[provider as keyof typeof PROVIDER_ENV_VARS]?.baseUrl ?? [];
  const candidates = configured
    ? [configured]
    : [
        MODEL_DISCOVERY_BASE_URLS[provider as keyof typeof MODEL_DISCOVERY_BASE_URLS],
        // The desktop app and `xum server` can start with different environments.
        ...names.map((name) => env[name]),
      ];
  const origins = candidates.flatMap((url) => {
    if (!url || !URL.canParse(url)) return [];
    const { protocol, origin } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? [origin] : [];
  });
  return [...new Set(origins)];
}

function plaintextSlots(config: ProvidersConfig): Array<Omit<Moved, "id">> {
  return Object.entries(config).flatMap(([provider, section]) =>
    listSecretSlots(section)
      // `op://` values are references of a removed integration, not secrets.
      .filter((slot) => !isCredentialPlaceholder(slot.value) && !slot.value.startsWith("op://"))
      .map((slot) => ({ provider, slot }))
  );
}

/** Puts the placeholders in the file, for the credentials that did not change since. */
async function applyMoved(moved: Moved[], deps: SealDeps): Promise<Moved[]> {
  let applied: Moved[] = [];
  await deps.leases.withProvidersFileLock(() => {
    const next: Record<string, BaseProviderConfig> = { ...deps.store.loadProvidersConfig() };
    const matching = moved.filter(({ provider, slot }) =>
      listSecretSlots(next[provider]).some((now) => isDeepStrictEqual(now, slot))
    );
    if (matching.length === 0) return;
    for (const { provider, slot, id } of matching) {
      next[provider] = withSecretSlot(next[provider], slot, id);
    }
    deps.store.saveProvidersConfig(next);
    applied = matching;
  });
  return applied;
}

interface SealDeps {
  broker: CredentialBroker;
  store: ProvidersConfigStore;
  leases: FileLeaseManager;
}

/**
 * Moves the plaintext credentials of providers.jsonc into the broker. Runs at startup and after
 * each change of the file, so it also covers a hand edit and a key that an older Xum saved.
 * A credential leaves the file only after the broker confirmed its copy; any failure keeps it.
 */
export async function sealProviderCredentials(deps: SealDeps): Promise<SealResult> {
  const { broker, store } = deps;
  const status = await broker.status();
  const result: SealResult = { status, sealed: 0, kept: [] };
  if (status.state !== "protected") return result;

  const moved: Moved[] = [];
  const config = store.loadProvidersConfig() ?? {};
  for (const { provider, slot } of plaintextSlots(config)) {
    const field = slot.header ?? slot.field;
    const origins = credentialOrigins(provider, config[provider] as Record<string, unknown>);
    try {
      if (origins.length === 0) throw new Error("Xum does not know which server gets it");
      const id = await broker.store({ value: slot.value, label: `${provider} ${field}`, origins });
      moved.push({ provider, slot, id });
    } catch (error) {
      result.kept.push({ provider, field, reason: getErrorMessage(error) });
    }
  }
  if (moved.length === 0) return result;

  const applied = await applyMoved(moved, deps).catch((error: unknown): Moved[] => {
    log.warn("[credential-broker] could not update providers.jsonc; it keeps its credentials", {
      error: getErrorMessage(error),
    });
    return [];
  });
  result.sealed = applied.length;
  for (const orphan of moved.filter((entry) => !applied.includes(entry))) {
    await broker.remove(orphan.id).catch((error: unknown) => {
      log.warn("[credential-broker] could not remove an unused credential", {
        error: getErrorMessage(error),
      });
    });
  }
  return result;
}
