import { isDeepStrictEqual } from "node:util";
import type { BaseProviderConfig } from "@/common/config/schemas/providersConfig";
import { CODEX_ENDPOINT, CODEX_OAUTH_TOKEN_URL } from "@/common/constants/codexOAuth";
import { MODEL_DISCOVERY_BASE_URLS } from "@/constants/modelDiscovery";
import { resolveConfigBaseUrl } from "@/common/utils/providers/baseUrl";
import { getErrorMessage } from "@/common/utils/errors";
import {
  isCredentialPlaceholder,
  listSecretSlots,
  withSecretAt,
  type SecretSlot,
} from "@/node/config/credentialRefs";
import type { FileLeaseManager } from "@/node/config/fileLeaseManager";
import type { ProvidersConfig, ProvidersConfigStore } from "@/node/config/providersConfigStore";
import { log } from "@/node/services/log";
import { parseCoderOauthAuth } from "@/node/utils/coderOauthAuth";
import { PROVIDER_ENV_VARS } from "@/node/utils/providerRequirements";
import type { BrokerStatus, CredentialBroker } from "./credentialBroker";

export interface SealResult {
  status: BrokerStatus;
  /** Credentials that moved into the broker in this run. */
  sealed: number;
  /** Credentials that stay in providers.jsonc, with the reason. */
  kept: Array<{ provider: string; field: string; reason: string }>;
}

interface PlannedSecret {
  slot: SecretSlot;
  origins: string[];
  /** Field of an OAuth answer -> the path of the credential that takes it. */
  grants?: Record<string, readonly string[]>;
}

/** Secrets that move together or not at all: a key alone, or every token of a login. */
interface PlannedGroup {
  provider: string;
  field: string;
  secrets: PlannedSecret[];
}

interface MovedGroup {
  provider: string;
  secrets: Array<{ slot: SecretSlot; id: string }>;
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

const LOGINS: Record<
  string,
  {
    /** The servers that get the token at `path`. */
    origins: (section: Record<string, unknown>, field: string) => string[];
    grants: Record<string, Record<string, string>>;
  }
> = {
  codexOauth: {
    origins: (_section, field) => [
      new URL(field === "refresh" ? CODEX_OAUTH_TOKEN_URL : CODEX_ENDPOINT).origin,
    ],
    grants: { refresh: { access_token: "access", refresh_token: "refresh" } },
  },
  coderOauth: {
    // The deployment that issued the tokens, not the configured one: they are valid only there.
    origins: (section) => {
      const issuer = parseCoderOauthAuth(section.coderOauth)?.deploymentUrl;
      return issuer !== undefined && URL.canParse(issuer) ? [new URL(issuer).origin] : [];
    },
    grants: { refresh: { access_token: "access", refresh_token: "refresh" } },
  },
};

function planGroups(config: ProvidersConfig): PlannedGroup[] {
  return Object.entries(config).flatMap(([provider, section]) => {
    const groups = new Map<string, PlannedGroup>();
    for (const slot of listSecretSlots(section)) {
      const [root, field] = slot.path;
      const login = Object.hasOwn(LOGINS, root) ? LOGINS[root] : undefined;
      const name = login ? root : slot.path.join(".");
      const group = groups.get(name) ?? { provider, field: name, secrets: [] };
      const grants = Object.entries(login?.grants[field] ?? {});
      group.secrets.push({
        slot,
        origins: login ? login.origins(section, field) : credentialOrigins(provider, section),
        ...(grants.length > 0
          ? { grants: Object.fromEntries(grants.map(([from, to]) => [from, [root, to]])) }
          : {}),
      });
      groups.set(name, group);
    }
    return [...groups.values()].filter((group) => group.secrets.some(({ slot }) => isPlain(slot)));
  });
}

function isPlain({ value }: SecretSlot): boolean {
  // `op://` values are references of a removed integration, not secrets.
  return !isCredentialPlaceholder(value) && !value.startsWith("op://");
}

/** Stores the secrets of a group in their order, so a grant names a credential that exists. */
async function storeGroup(group: PlannedGroup, broker: CredentialBroker): Promise<MovedGroup> {
  const ids = new Map<string, string>();
  const secrets: MovedGroup["secrets"] = [];
  try {
    for (const { slot, origins, grants } of group.secrets) {
      const key = slot.path.join(".");
      if (!isPlain(slot)) {
        ids.set(key, slot.value);
        continue;
      }
      if (origins.length === 0) throw new Error("Xum does not know which server gets it");
      const id = await broker.store({
        value: slot.value,
        label: `${group.provider} ${key}`,
        origins,
        ...(grants
          ? {
              grants: Object.fromEntries(
                Object.entries(grants).map(([field, path]) => [
                  field,
                  ids.get(path.join(".")) ?? "self",
                ])
              ),
            }
          : {}),
      });
      ids.set(key, id);
      secrets.push({ slot, id });
    }
    return { provider: group.provider, secrets };
  } catch (error) {
    await removeUnused([{ provider: group.provider, secrets }], broker);
    throw error;
  }
}

async function removeUnused(groups: MovedGroup[], broker: CredentialBroker): Promise<void> {
  for (const { id } of groups.flatMap((group) => group.secrets)) {
    await broker.remove(id).catch((error: unknown) => {
      log.warn("[credential-broker] could not remove an unused credential", {
        error: getErrorMessage(error),
      });
    });
  }
}

/** Puts the placeholders in the file, for the groups that did not change since. */
async function applyMoved(moved: MovedGroup[], deps: SealDeps): Promise<MovedGroup[]> {
  let applied: MovedGroup[] = [];
  await deps.leases.withProvidersFileLock(() => {
    const next: Record<string, BaseProviderConfig> = { ...deps.store.loadProvidersConfig() };
    const matching = moved.filter(({ provider, secrets }) => {
      const now = listSecretSlots(next[provider]);
      return secrets.every(({ slot }) => now.some((entry) => isDeepStrictEqual(entry, slot)));
    });
    if (matching.length === 0) return;
    for (const { provider, secrets } of matching) {
      next[provider] = secrets.reduce<BaseProviderConfig>(
        (section, { slot, id }) => withSecretAt(section, slot.path, id),
        next[provider]
      );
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

  const moved: MovedGroup[] = [];
  for (const group of planGroups(store.loadProvidersConfig() ?? {})) {
    try {
      moved.push(await storeGroup(group, broker));
    } catch (error) {
      result.kept.push({
        provider: group.provider,
        field: group.field,
        reason: getErrorMessage(error),
      });
    }
  }
  if (moved.length === 0) return result;

  const applied = await applyMoved(moved, deps).catch((error: unknown): MovedGroup[] => {
    log.warn("[credential-broker] could not update providers.jsonc; it keeps its credentials", {
      error: getErrorMessage(error),
    });
    return [];
  });
  result.sealed = applied.flatMap((group) => group.secrets).length;
  await removeUnused(
    moved.filter((group) => !applied.includes(group)),
    broker
  );
  return result;
}
