import { isDeepStrictEqual } from "node:util";
import type { BaseProviderConfig } from "@/common/config/schemas/providersConfig";
import { CODER_AI_PROVIDERS_PATH, CODER_AIBRIDGE_PATH } from "@/common/constants/coderOAuth";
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
import {
  KEY_HEADERS,
  type BrokerStatus,
  type CredentialBroker,
  type CredentialUse,
} from "./credentialBroker";

export interface SealResult {
  status: BrokerStatus;
  /** Credentials that moved into the broker in this run. */
  sealed: number;
  /** Credentials that stay in providers.jsonc, with the reason. */
  kept: Array<{ provider: string; field: string; reason: string }>;
}

interface PlannedSecret {
  slot: SecretSlot;
  /** The grants name paths here, not credentials: those exist only once they are stored. */
  use: CredentialUse;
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

const RENEWS = { access_token: "access", refresh_token: "refresh" };

function codexUse(_section: Record<string, unknown>, field: string): CredentialUse {
  return field === "refresh"
    ? { exchange: [CODEX_OAUTH_TOKEN_URL], grants: RENEWS }
    : {
        origins: [new URL(CODEX_ENDPOINT).origin],
        paths: [new URL(CODEX_ENDPOINT).pathname],
        headers: KEY_HEADERS,
      };
}

function coderUse(section: Record<string, unknown>, field: string): CredentialUse {
  // The deployment that issued the tokens, not the configured one: they are valid only there.
  const login = parseCoderOauthAuth(section.coderOauth);
  const issuer = login?.deploymentUrl;
  if (issuer === undefined || !URL.canParse(issuer)) return {};
  const origins = [new URL(issuer).origin];
  if (field === "access") {
    // Coder tokens have no scope: this one could also make a new token, or open a workspace.
    const paths = [CODER_AIBRIDGE_PATH, CODER_AI_PROVIDERS_PATH];
    return { origins, paths, headers: KEY_HEADERS };
  }
  if (field === "registrationAccessToken") {
    const client = login?.registrationClientUri ?? "";
    const paths = [URL.canParse(client) ? new URL(client).pathname : "/oauth2/clients"];
    return { origins, paths, headers: KEY_HEADERS };
  }
  const exchange = [`${issuer}/oauth2/tokens`, `${issuer}/oauth2/revoke`];
  return field === "refresh" ? { exchange, grants: RENEWS } : { exchange };
}

/** The use of each field of a login. The grants name fields of the same login. */
const LOGINS: Record<string, typeof codexUse> = { codexOauth: codexUse, coderOauth: coderUse };

function placesOf(provider: string, section: BaseProviderConfig, path: readonly string[]) {
  const [root, field] = path;
  if (Object.hasOwn(LOGINS, root)) return LOGINS[root](section, field);
  const origins = credentialOrigins(provider, section);
  // A custom header is stored whole and goes only into the header of that name.
  return origins.length === 0
    ? {}
    : { origins, headers: root === "headers" ? [field] : KEY_HEADERS };
}

function planGroups(config: ProvidersConfig): PlannedGroup[] {
  return Object.entries(config).flatMap(([provider, section]) => {
    const groups = new Map<string, PlannedGroup>();
    for (const slot of listSecretSlots(section)) {
      const name = Object.hasOwn(LOGINS, slot.path[0]) ? slot.path[0] : slot.path.join(".");
      const group = groups.get(name) ?? { provider, field: name, secrets: [] };
      group.secrets.push({ slot, use: placesOf(provider, section, slot.path) });
      groups.set(name, group);
    }
    return [...groups.values()].filter((group) => group.secrets.some(({ slot }) => isPlain(slot)));
  });
}

function isPlain({ value }: SecretSlot): boolean {
  // `op://` values are references of a removed integration, not secrets.
  return !isCredentialPlaceholder(value) && !value.startsWith("op://");
}

/** Puts credentials in place of the field names: "self" is the one that is stored now. */
function namedGrants(
  grants: Record<string, string>,
  field: string,
  ids: ReadonlyMap<string, string>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(grants).flatMap(([from, to]) => {
      const id = to === field ? "self" : ids.get(to);
      return id === undefined ? [] : [[from, id]];
    })
  );
}

/** Stores the secrets of a group in their order, so a grant names a credential that exists. */
async function storeGroup(group: PlannedGroup, broker: CredentialBroker): Promise<MovedGroup> {
  const ids = new Map<string, string>();
  const moved: MovedGroup = { provider: group.provider, secrets: [] };
  try {
    for (const { slot, use } of group.secrets) {
      const field = slot.path[slot.path.length - 1];
      let id = slot.value;
      if (isPlain(slot)) {
        if (!use.origins && !use.exchange) {
          throw new Error("Xum does not know which server gets it");
        }
        id = await broker.store({
          value: slot.value,
          label: `${group.provider} ${slot.path.join(".")}`,
          ...use,
          grants: use.grants && namedGrants(use.grants, field, ids),
        });
        moved.secrets.push({ slot, id });
      }
      ids.set(field, id);
    }
    return moved;
  } catch (error) {
    await removeUnused([moved], broker);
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
    const next: Record<string, BaseProviderConfig> = { ...deps.store.readProvidersConfig() };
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
  const status = await deps.broker.status();
  const result: SealResult = { status, sealed: 0, kept: [] };
  if (status.state !== "protected") return result;
  const groups = planGroups(deps.store.readProvidersConfig() ?? {});
  if (groups.length === 0) return result;
  const seal = () => sealGroups(result, deps);
  // A Coder refresh saves its new tokens only while the file still holds the one it used.
  return groups.some((group) => group.field === "coderOauth")
    ? deps.leases.withCoderOauthRefreshLock(seal)
    : seal();
}

async function sealGroups(result: SealResult, deps: SealDeps): Promise<SealResult> {
  const { broker, store } = deps;

  const moved: MovedGroup[] = [];
  for (const group of planGroups(store.readProvidersConfig() ?? {})) {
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
