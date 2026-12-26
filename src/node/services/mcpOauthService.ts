import { credentialFetch } from "@/node/services/credentialBroker/brokeredInit";
import type { CredentialBroker } from "@/node/services/credentialBroker/credentialBroker";
import {
  hasPlainMcpSecret,
  sealMcpCredentials,
} from "@/node/services/credentialBroker/sealMcpCredentials";
import * as crypto from "crypto";
import assert from "@/common/utils/assert";
import { getOwn } from "@/common/utils/getOwn";
import * as http from "http";
import type { IncomingHttpHeaders } from "http";
import * as path from "path";
import * as fsPromises from "fs/promises";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import {
  auth,
  type AuthProvider,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  type FetchLike,
  IssuerMismatchError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client";
import type { Config } from "@/node/config";
import type { MCPConfigService } from "@/node/services/mcpConfigService";
import type { WindowService } from "@/node/services/windowService";
import type { TelemetryService } from "@/node/services/telemetryService";
import { isProjectTrusted } from "@/node/utils/projectTrust";
import { log } from "@/node/services/log";
import type { Result } from "@/common/types/result";
import { Err, Ok } from "@/common/types/result";
import { roundToBase2 } from "@/common/telemetry/utils";
import type { MCPServerOAuthConfig } from "@/common/types/mcp";
import {
  MCP_OAUTH_SERVER_CALLBACK_PATH,
  XUM_MCP_OAUTH_CLIENT_METADATA,
  clientDocumentCandidates,
  flowIdOfState,
  relayState,
  selfHostedClientMetadataDocument,
  type ClientDocumentCandidate,
  type ClientMetadataDocument,
} from "@/common/constants/mcpOauthClientMetadata";
import {
  chooseFlowClient,
  probeClientDocument,
  serverClientFacts,
  type ClientDocumentProbe,
} from "@/node/services/mcpOauthClientChoice";
import { readPluginClientSecret } from "@/node/services/agentPlugins/openaiMcpAuth";
import type {
  MCPOAuthAuthStatus,
  MCPOAuthClientInformation,
  MCPOAuthPendingServerConfig,
  MCPOAuthStoredCredentials,
  MCPOAuthTokens,
} from "@/common/types/mcpOauth";
import { stripTrailingSlashes } from "@/node/utils/pathUtils";
import { MutexMap } from "@/node/utils/concurrency/mutexMap";
import { closeServer, createDeferred, renderOAuthCallbackHtml } from "@/node/utils/oauthUtils";
import { getErrorMessage } from "@/common/utils/errors";
import { hasErrorCode } from "@/node/services/tools/skillFileUtils";
import {
  pinnedHttpsStatusProbe,
  type PinnedHttpsStatusProbe,
} from "@/node/utils/network/pinnedHttpsFetch";

const DEFAULT_DESKTOP_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_SERVER_TIMEOUT_MS = 10 * 60 * 1000;
const OAUTH_FLOW_CANCELLED = "OAuth flow cancelled";
/** Caller-generated flow IDs double as the OAuth state, so they must be long and URL-safe. */
const CALLER_FLOW_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_PRE_CANCELLED_FLOWS = 256;
const COMPLETED_FLOW_TTL_MS = 60 * 1000;
/** Shown on the callback page when a sign-out or another sign-in superseded this sign-in. */
const DROPPED_SIGN_IN_ERROR =
  "Sign-in cancelled: this server was signed out or signed in again while the sign-in finished. Xum saved no credentials from it.";
const STORE_FILE_NAME = "mcp-oauth.json";
// RFC 6749 §4.1.2.1 authorization-response error codes (safe to display).
const RFC6749_AUTHORIZATION_ERROR_CODES = new Set([
  "invalid_request",
  "unauthorized_client",
  "access_denied",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
]);

interface McpOauthStoreFileV1 {
  version: 1;
  /** projectPath -> serverName -> stored credentials */
  entries: Record<string, Record<string, MCPOAuthStoredCredentials>>;
}

interface McpOauthStoreFileV2 {
  version: 2;
  /**
   * Global credentials store.
   *
   * Keyed by normalizeServerUrlForComparison(creds.serverUrl).
   */
  entries: Record<string, MCPOAuthStoredCredentials>;
}

type McpOauthStoreFile = McpOauthStoreFileV2;

function createEmptyStore(): McpOauthStoreFileV2 {
  return { version: 2, entries: {} };
}

// Exported for focused unit tests (WWW-Authenticate parsing) without requiring
// a real OAuth server.
export interface BearerChallenge {
  /** The full raw WWW-Authenticate header value (best-effort). */
  raw: string;
  scope?: string;
  resourceMetadataUrl?: URL;
}

interface OAuthFlowBase {
  flowId: string;
  projectPath: string;
  serverName: string;

  /**
   * The configured MCP server URL (hash stripped), used for OAuth discovery/authorization.
   *
   * Important: Do NOT normalize trailing slashes here. Some servers rely on a trailing
   * slash (e.g. /mcp/) so relative OAuth discovery URLs resolve under that base path.
   */
  serverUrlForDiscovery: string;

  /**
   * Normalized MCP server URL used only for credential keying and comparison.
   *
   * We treat /foo and /foo/ as equivalent for stored credentials, so we strip a
   * non-root trailing slash.
   */
  serverUrlForStoreKey: string;

  transport: "http" | "sse" | "auto";
  startedAtMs: number;

  /**
   * OAuth client information registered for this specific flow.
   *
   * We keep the per-flow client_id in memory for the subsequent authorization
   * code exchange.
   */
  clientInformation: MCPOAuthClientInformation | null;

  authorizeUrl: string;
  /**
   * The redirect URI the authorization request sends and the code exchange repeats. It starts
   * as the callback where this Xum server receives the response; the start's client choice
   * replaces it with the relay page's URL for a sign-in through the relay (chooseFlowClient).
   */
  redirectUri: string;
  /**
   * The state the authorization request sends: the flow ID, or for a sign-in through the relay
   * the flow ID with this server's origin (relayState). A callback must send it back whole.
   */
  state: string;

  /** Optional values discovered from WWW-Authenticate. */
  scope?: string;
  resourceMetadataUrl?: URL;

  /** PKCE verifier for this flow (set by the MCP SDK auth()). */
  codeVerifier: string | null;

  /** Plugin OAuth settings; the client secret lives only here, in memory. */
  plugin?: { config: MCPServerOAuthConfig; clientSecret?: string };
  discoveryState: OAuthDiscoveryState | undefined;

  timeout: ReturnType<typeof setTimeout>;
  cleanupTimeout: ReturnType<typeof setTimeout> | null;

  resultPromise: Promise<Result<void, string>>;
  resolveResult: (result: Result<void, string>) => void;
  settled: boolean;
  /**
   * Set when mcp_oauth_flow_started was sent. A flow that settles before (deadline, Cancel,
   * sign-out or shutdown during discovery) sends no end event either (#6565).
   */
  startReported: boolean;
  /** The server key's sign-out generation when the flow started (see signOutGenerations). */
  signOutGeneration: number;
  /** Aborted when the flow settles: the start's discovery requests end with it (#6164). */
  startAbort: AbortController;
}

/** The server a sign-in runs against (see resolveServerForOauthFlow). */
interface OAuthFlowServer {
  serverUrlForDiscovery: string;
  serverUrlForStoreKey: string;
  transport: "http" | "sse" | "auto";
  oauth?: MCPServerOAuthConfig;
}

interface DesktopFlow extends OAuthFlowBase {
  server: http.Server;
}

type ServerFlow = OAuthFlowBase;

/** baseScopes always; defaultScopes replace the discovered scope. */
function resolvePluginScope(
  config: MCPServerOAuthConfig,
  discovered: string | undefined
): string | undefined {
  const defaults = config.defaultScopes ?? discovered?.split(" ").filter(Boolean) ?? [];
  const scopes = [...new Set([...(config.baseScopes ?? []), ...defaults])];
  return scopes.length > 0 ? scopes.join(" ") : undefined;
}

/**
 * A standalone authorizationServerBase only changes where discovery fetches metadata. The SDK
 * refuses metadata whose `issuer` is not that URL (path included, RFC 8414 §3.3), so a
 * tenant-A base never yields tenant-B endpoints. Plugins cannot override the authorization or
 * token endpoints: follow-up #6142 binds such overrides to verified issuer metadata.
 */
function pluginDiscoveryState(config?: MCPServerOAuthConfig): OAuthDiscoveryState | undefined {
  const base = config?.discovery?.authorizationServerBase;
  return base !== undefined ? { authorizationServerUrl: base } : undefined;
}

/**
 * Whether `url` sits under the issuer identifier: same origin and a path inside the issuer's
 * path (a whole segment, so `/tenant-a` does not cover `/tenant-ab`).
 */
function isUnderIssuer(url: string, issuer: string): boolean {
  const target = new URL(url);
  const base = new URL(issuer);
  if (target.origin !== base.origin) return false;
  const prefix = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  return target.pathname === base.pathname || target.pathname.startsWith(prefix);
}

/**
 * The discovery state a sign-in starts from. A standalone registrationUrl replaces the
 * discovered registration endpoint, so discovery runs here first: the SDK registers with the
 * metadata it is given. SECURITY AUDIT: the metadata is issuer-checked by the SDK, and the URL
 * is kept only when it is the metadata's own registration_endpoint or sits under the full
 * issuer URL (path prefix, not just origin: tenants can share one origin). Otherwise it is
 * dropped and plain discovery applies.
 */
async function pluginFlowDiscoveryState(
  config: MCPServerOAuthConfig,
  challenge: BearerChallenge | null,
  serverUrlForDiscovery: string,
  fetchFn: FetchLike
): Promise<OAuthDiscoveryState | undefined> {
  const registrationUrl = config.discovery?.registrationUrl;
  if (registrationUrl === undefined) return pluginDiscoveryState(config);
  const base = config.discovery?.authorizationServerBase;
  try {
    const discovered =
      base !== undefined
        ? {
            authorizationServerUrl: base,
            authorizationServerMetadata: await discoverAuthorizationServerMetadata(base, {
              fetchFn,
            }),
          }
        : await discoverOAuthServerInfo(serverUrlForDiscovery, {
            fetchFn,
            ...(challenge?.resourceMetadataUrl !== undefined
              ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
              : {}),
          });
    const metadata = discovered.authorizationServerMetadata;
    if (metadata === undefined) return pluginDiscoveryState(config);
    if (
      registrationUrl !== metadata.registration_endpoint &&
      !isUnderIssuer(registrationUrl, metadata.issuer)
    ) {
      log.warn("[MCP OAuth] Ignoring a plugin registrationUrl outside the issuer", {
        issuer: metadata.issuer,
      });
      return pluginDiscoveryState(config);
    }
    return {
      authorizationServerUrl: String(discovered.authorizationServerUrl),
      authorizationServerMetadata: { ...metadata, registration_endpoint: registrationUrl },
      ...("resourceMetadata" in discovered && discovered.resourceMetadata !== undefined
        ? { resourceMetadata: discovered.resourceMetadata }
        : {}),
    };
  } catch (error) {
    // The SDK repeats discovery and reports the failure to the user.
    log.debug("[MCP OAuth] Plugin registrationUrl discovery failed", { error });
    return pluginDiscoveryState(config);
  }
}

/** `fetch` whose requests also end when `signal` aborts. */
function abortableFetch(signal: AbortSignal): FetchLike {
  return (url, init) =>
    credentialFetch(url, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
}

/** The first value of a comma-separated proxy header, trimmed ("" when absent). */
function firstHeaderValue(value: string | string[] | undefined): string {
  return typeof value === "string" ? (value.split(",")[0]?.trim() ?? "") : "";
}

/** The origin a proxy (or the client) names: X-Forwarded-Proto (default http), X-Forwarded-Host or Host. */
function forwardedOrigin(headers: IncomingHttpHeaders | undefined): string | undefined {
  const host = firstHeaderValue(headers?.["x-forwarded-host"] ?? headers?.host);
  if (!host) return undefined;
  const raw = `${firstHeaderValue(headers?.["x-forwarded-proto"]) || "http"}://${host}`;
  // An unparseable host stays raw, so the flow start reports an invalid redirect URI.
  return URL.canParse(raw) ? new URL(raw).origin : raw;
}

/**
 * The public origin of a request to this Xum server: its Origin header, else forwardedOrigin.
 * A server-mode sign-in's redirect URI derives from it. The self-hosted client ID metadata
 * document uses forwardedOrigin, which gives the same origin when the browser's Origin matches
 * the proxy's headers; when they differ, no document matches and the sign-in keeps DCR.
 */
function requestOrigin(headers: IncomingHttpHeaders | undefined): string | undefined {
  const origin = typeof headers?.origin === "string" ? headers.origin.trim() : "";
  return URL.canParse(origin) ? new URL(origin).origin : forwardedOrigin(headers);
}

/** A plugin's registered client (skips DCR). The SDK sends client_secret to the token endpoint only. */
function pluginClient(
  config: MCPServerOAuthConfig | undefined,
  clientSecret: string | undefined
): MCPOAuthClientInformation | undefined {
  if (config?.clientId === undefined) return undefined;
  return {
    client_id: config.clientId,
    ...(clientSecret !== undefined ? { client_secret: clientSecret } : {}),
    ...(config.tokenEndpointAuthMethod !== undefined
      ? { token_endpoint_auth_method: config.tokenEndpointAuthMethod }
      : {}),
  };
}

// Keyed by instance instead of a `#raw` field: Bun (through 1.4.3) emits a `#private` field
// natively, and any class with one makes Bun's coverage read every line of this file as hit
// (oven-sh/bun#41528). A WeakMap keeps the value off the object like the field did.
const exactResourceHrefs = new WeakMap<ExactResourceURL, string>();
function rawHref(url: ExactResourceURL): string {
  const raw = exactResourceHrefs.get(url);
  assert(raw !== undefined, "ExactResourceURL stores its href in the constructor");
  return raw;
}

/**
 * A URL whose serialization is the configured string. The SDK sends `resource.href` in the
 * authorization, token and refresh requests, and `new URL("https://api.example.com").href`
 * appends a slash: an authorization server that compares RFC 8707 resources exactly rejects
 * that. The value is still validated as a URL by the constructor.
 */
class ExactResourceURL extends URL {
  constructor(raw: string) {
    super(raw);
    exactResourceHrefs.set(this, raw);
  }
  override get href(): string {
    return rawHref(this);
  }
  override toString(): string {
    return rawHref(this);
  }
  override toJSON(): string {
    return rawHref(this);
  }
}

/**
 * Defense in depth for the plugin resource (mcpConfig already dropped one
 * that does not cover the server): the SDK's own resource/server rule.
 */
function pluginResourceValidator(resource: string): (serverResource: URL) => Promise<URL> {
  return (serverResource) =>
    checkResourceAllowed({ requestedResource: serverResource, configuredResource: resource })
      ? Promise.resolve(new ExactResourceURL(resource))
      : Promise.reject(
          new Error(`Plugin resource ${resource} does not cover ${serverResource.href}`)
        );
}

/**
 * The issuer a plugin config pins: its authorizationServerBase (the SDK verifies the metadata
 * issuer is exactly that URL). Undefined when discovery picks the issuer: then it is the
 * server's own choice, which no plugin update changes, and the SDK's auth() already discards
 * credentials stamped by another issuer before a refresh (SEP-2352).
 */
function pinnedIssuer(config: MCPServerOAuthConfig | undefined): string | undefined {
  return config?.discovery?.authorizationServerBase;
}

/** The SDK's SEP-2352 comparison: one trailing slash of difference is the same issuer. */
function issuersMatch(a: string, b: string): boolean {
  return a === b || a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

/**
 * Whether the tokens' granted scope holds every base scope of the plugin. A stored token
 * without `scope` fails when base scopes are required: it can come from an earlier sign-in at
 * this URL that requested less. Xum records the requested scope when a grant omits it (RFC 6749
 * §5.1), and a refresh without scope keeps the stored one (§6), so its own grants carry it.
 */
function grantCoversBaseScopes(
  scope: string | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  return missingBaseScopes(scope, config).length === 0;
}

/**
 * The base-scope check of stored tokens: Xum's recorded request when there is one (the plugin's
 * own scope names, #6564), else the granted scope (tokens stored before the record existed).
 */
function tokensCoverBaseScopes(
  tokens: MCPOAuthTokens | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  return grantCoversBaseScopes(tokens?.requested_scope ?? tokens?.scope, config);
}

/** Scope strings are space-separated sets (RFC 6749 §3.3); a configured entry can hold several. */
function scopeSet(scopes: readonly string[]): Set<string> {
  return new Set(scopes.flatMap((scope) => scope.split(/\s+/)).filter(Boolean));
}

/** The plugin's base scopes that `scope` (a granted scope string) does not hold. */
function missingBaseScopes(
  scope: string | undefined,
  config: MCPServerOAuthConfig | undefined
): string[] {
  const granted = scopeSet(scope !== undefined ? [scope] : []);
  return [...scopeSet(config?.baseScopes ?? [])].filter((base) => !granted.has(base));
}

/**
 * The scope fields an interactive grant stores. A grant without scope is the requested scope
 * (RFC 6749 §5.1). The request is recorded too: the base-scope check compares it, not the
 * granted names, because some servers rename granted scopes (#6564).
 *
 * A grant that only names requested scopes and lacks a base scope is a narrower grant: the
 * sign-in fails, because those tokens cannot serve the plugin (#6141). A grant that names a
 * scope outside the request is renamed (Entra permissions for `.default`, Google URL forms of
 * short names): Xum cannot tell which requested scope it covers, so it keeps it and logs both.
 */
function grantScopeFields(
  granted: string | undefined,
  flow: Pick<OAuthFlowBase, "scope" | "plugin">
): { scope?: string; requested_scope?: string } {
  const scope = granted ?? flow.scope;
  if (missingBaseScopes(scope, flow.plugin?.config).length > 0)
    refuseNarrowerGrant(scope, flow.scope);
  return {
    ...(scope !== undefined ? { scope } : {}),
    ...(flow.scope !== undefined ? { requested_scope: flow.scope } : {}),
  };
}

/** Throws for a narrower grant (only requested names); logs a renamed one (see grantScopeFields). */
function refuseNarrowerGrant(granted: string | undefined, requested: string | undefined): void {
  const requestedNames = scopeSet(requested !== undefined ? [requested] : []);
  const grantedNames = scopeSet(granted !== undefined ? [granted] : []);
  if (![...grantedNames].some((name) => !requestedNames.has(name)))
    throw new Error(
      `The authorization server granted less than the plugin requires: requested "${requested ?? ""}", granted "${granted ?? ""}"`
    );
  log.warn("[MCP OAuth] The granted scope does not name every requested base scope", {
    requested,
    granted,
  });
}

/**
 * SDK tokens from a token response. `requested_scope` is Xum's own record of the request, so a
 * server-supplied field of that name is dropped: it must not decide the base-scope check.
 */
function serverTokens(tokens: Parameters<OAuthClientProvider["saveTokens"]>[0]): MCPOAuthTokens {
  const copy: MCPOAuthTokens = { ...tokens };
  delete copy.requested_scope;
  return copy;
}

/**
 * The use-time rule that decides whether stored credentials may serve a server: they belong
 * to the client and the issuer that minted them. A plugin with another provided client, or one
 * that pins another issuer (a second plugin at the same URL, an update, a remove and re-add),
 * must not use them, and must never refresh client A's token with client B. Sign-out on update
 * is only cleanup: a write from an old-identity flow or refresh that lands after it carries the
 * old client ID or issuer stamp, so it never matches the new config, and a later sign-in
 * overwrites it.
 *
 * SECURITY: with a pinned issuer, credentials must carry a matching issuer stamp (or a matching
 * legacy `authorization_server` binding). Unstamped ones are refused and the user signs in
 * again: the SDK would stamp them with the pinned issuer and post the refresh token there, so a
 * plugin update that moves authorizationServerBase to another origin could collect it. Without
 * a pinned issuer unstamped credentials pass, like in the SDK (non-plugin servers unchanged).
 *
 * Tokens whose granted scope lacks one of the plugin's baseScopes do not match either (#6141):
 * a plugin can reuse a URL that an earlier sign-in authorized with narrower scopes. Known limit:
 * a change of only defaultScopes or resource (same client, same issuer) keeps the old tokens
 * until the server asks for re-authorization; the update-time sign-out covers the normal path.
 */
function storedClientMatches(
  stored: MCPOAuthStoredCredentials | null | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  return storedClientUsable(stored, config) && tokensCoverBaseScopes(stored?.tokens, config);
}

/**
 * storedClientMatches without the scope check: whether the stored client may serve a refresh.
 * After invalid_grant the SDK drops the tokens and retries with the client; refusing it there
 * would make the SDK register a new client instead of reaching the sign-in-required path.
 */
function storedClientUsable(
  stored: MCPOAuthStoredCredentials | null | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  return (
    storedClientIdMatches(stored?.clientInformation, config) && storedIssuerMatches(stored, config)
  );
}

/**
 * The client part of storedClientMatches. A config with a provided client needs that client.
 * A config without one (dynamic registration, or a server the user configured) refuses a
 * plugin's provided client: two servers at one URL share one record, and the record holds the
 * other plugin's account (#6159). Known limit: a provided client stored before the mark existed
 * reads as a registered one.
 */
function storedClientIdMatches(
  stored: MCPOAuthClientInformation | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  if (config?.clientId === undefined) return stored?.provided_by_plugin !== true;
  return stored?.client_id === config.clientId;
}

/** The pinned-issuer part of storedClientMatches. */
function storedIssuerMatches(
  stored: MCPOAuthStoredCredentials | null | undefined,
  config: MCPServerOAuthConfig | undefined
): boolean {
  const issuer = pinnedIssuer(config);
  if (issuer === undefined) return true;
  // Each record the SDK reads must be bound to the pinned issuer: its SEP-2352 stamp, or for a
  // pre-upgrade record its legacy authorization_server binding.
  return [stored?.clientInformation, stored?.tokens].every((record) => {
    if (record === undefined) return true;
    const binding = record.issuer ?? record.authorization_server;
    return binding !== undefined && issuersMatch(binding, issuer);
  });
}

/**
 * Why a token write must be dropped (a log phrase), or undefined when it may replace the
 * stored tokens. Two plugin servers can share an MCP URL with different clients, and their
 * sign-ins interleave: A saves client A, B saves client B, then A's token lands. One record per
 * URL cannot hold both, so a token for a client that is no longer stored is dropped (never
 * client B with token A, #6159). The losing server signs in once more. No stored client also
 * drops the write: after a logout, a late token from client A would otherwise create a
 * tokens-only entry that client B's later saveClientInformation keeps. Every flow saves its
 * client (the SDK stamps the issuer on a provided client) before its tokens.
 *
 * The same client ID can be stored for another issuer: a later sign-in pinned to another
 * authorizationServerBase replaced the client record. A late token of the old issuer would
 * leave a mixed record that storedClientMatches refuses, signing the new issuer out (#6297).
 * So the SDK's issuer stamps must match; a legacy unstamped record has none to compare.
 *
 * A renewal refreshes one stored grant (renewGrant). When another write replaced that grant
 * meanwhile (a new sign-in, or a refresh by a second Xum backend), the refresh answer is
 * dropped: it would overwrite the newer grant, and a scope-less answer would carry that
 * grant's scope (#6141).
 */
function tokenWriteConflict(
  stored: MCPOAuthStoredCredentials | undefined,
  input: { clientId?: string; tokens: MCPOAuthTokens; refreshedFrom?: MCPOAuthTokens }
): string | undefined {
  if (input.refreshedFrom !== undefined && !sameGrant(stored?.tokens, input.refreshedFrom))
    return "of a refresh whose token another write replaced";
  return clientConflict(stored?.clientInformation, input.clientId, input.tokens);
}

/** The client and issuer part of tokenWriteConflict. */
function clientConflict(
  storedClient: MCPOAuthClientInformation | undefined,
  clientId: string | undefined,
  tokens: MCPOAuthTokens
): string | undefined {
  if (clientId !== undefined && storedClient?.client_id !== clientId)
    return "of a client that is no longer stored";
  const issuer = tokens.issuer;
  if (issuer === undefined || storedClient?.issuer === undefined) return undefined;
  return issuersMatch(storedClient.issuer, issuer)
    ? undefined
    : "of another issuer than the stored client's";
}

/** A refresh response without scope keeps the refreshed grant's scope (RFC 6749 §6). */
function refreshedScope(input: { tokens: MCPOAuthTokens; refreshedFrom?: MCPOAuthTokens }): {
  scope?: string;
  requested_scope?: string;
} {
  return { ...scopeFields(input.refreshedFrom), ...scopeFields(input.tokens) };
}

/** The defined scope fields of `tokens` (MCPOAuthTokens.scope and requested_scope). */
function scopeFields(tokens: MCPOAuthTokens | undefined): {
  scope?: string;
  requested_scope?: string;
} {
  return {
    ...(tokens?.scope !== undefined ? { scope: tokens.scope } : {}),
    ...(tokens?.requested_scope !== undefined ? { requested_scope: tokens.requested_scope } : {}),
  };
}

/** The same stored grant: the SDK's issuer back-stamp keeps both tokens. */
function sameGrant(a: MCPOAuthTokens | undefined, b: MCPOAuthTokens): boolean {
  return a?.access_token === b.access_token && a.refresh_token === b.refresh_token;
}

/** A connection's request for a renewal of the stored grant (McpOauthService.renewGrant). */
interface GrantRenewal {
  serverUrl: string;
  oauth: MCPServerOAuthConfig | undefined;
  /** The bearer the connection presented (McpOauthService.bearerOf); undefined when it had none. */
  refused: string | undefined;
  /** The SDK's context of the 401: the response, and the connection's URL and fetch. */
  unauthorized: Parameters<NonNullable<AuthProvider["onUnauthorized"]>>[0];
}

/** The identity of a stored client record: its ID and SEP-2352 issuer stamp (null: none). */
type StoredClientIdentity = { client_id: string; issuer?: string } | null;

function storedClientIdentity(stored: MCPOAuthClientInformation | undefined): StoredClientIdentity {
  return stored ? { client_id: stored.client_id, issuer: stored.issuer } : null;
}

/**
 * Whether the stored client is no longer the one a background refresh read. The SDK back-stamps
 * an unstamped client with the refresh's issuer; a sign-in for another issuer with the same
 * client ID can replace the record in between, and the back-stamp must not undo it (#6297).
 */
function storedClientReplaced(
  stored: MCPOAuthClientInformation | undefined,
  expected: StoredClientIdentity | undefined
): boolean {
  if (expected === undefined) return false;
  return stored?.client_id !== expected?.client_id || stored?.issuer !== expected?.issuer;
}

/**
 * An interactive sign-in whose credentials were dropped must fail: the SDK's auth() would
 * otherwise return AUTHORIZED and the callback page would say "Login complete" with nothing
 * stored (#6297). A renewal (no flow generation) drops silently: renewGrant then reads the
 * store and asks for a sign-in if needed.
 */
function rejectDroppedFlowSave(saved: boolean, flowGeneration: number | undefined): void {
  if (!saved && flowGeneration !== undefined) throw new Error(DROPPED_SIGN_IN_ERROR);
}

/**
 * The client record the store receives. SECURITY AUDIT: the store (mcp-oauth.json) never
 * receives a plugin client secret. A provided client is marked, so a config without one does
 * not use it (storedClientIdMatches).
 */
function persistedClientInfo(
  info: MCPOAuthClientInformation,
  config: MCPServerOAuthConfig | undefined
): MCPOAuthClientInformation {
  if (config?.clientId === undefined) return info;
  const persisted: MCPOAuthClientInformation = { ...info, provided_by_plugin: true };
  delete persisted.client_secret;
  return persisted;
}

async function readClientSecret(config?: MCPServerOAuthConfig): Promise<string | undefined> {
  if (config?.clientSecretSource === undefined || config.clientId === undefined) return undefined;
  try {
    return await readPluginClientSecret(config.clientSecretSource, config.clientId);
  } catch (error) {
    // Never log the file content: it holds the secret. readPluginClientSecret reports a
    // parse failure as a fixed category; read errors name only the path.
    log.warn("[MCP OAuth] Could not read the plugin client secret", {
      serverName: config.clientSecretSource.serverName,
      error: getErrorMessage(error),
    });
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeProjectPathKey(projectPath: string): string {
  // Keep keys stable across callers; config already strips trailing slashes.
  return stripTrailingSlashes(projectPath);
}

/**
 * Normalizes an MCP server URL only for keying/comparing stored credentials.
 *
 * Important: This MUST NOT be used for OAuth discovery/authorization requests.
 * Removing a trailing slash changes how relative URLs resolve (e.g. /mcp vs /mcp/).
 */
function normalizeServerUrlForComparison(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl);

    // Avoid accidental mismatch from an irrelevant hash.
    url.hash = "";

    // Normalize trailing slashes for comparison (treat /foo and /foo/ as equivalent).
    if (url.pathname.endsWith("/") && url.pathname !== "/") {
      url.pathname = url.pathname.slice(0, -1);
    }

    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Sanitizes an MCP server URL for network requests.
 *
 * This intentionally does not normalize the pathname; we only strip the hash.
 */
function sanitizeServerUrlForRequest(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    // Avoid accidental mismatch from an irrelevant hash.
    url.hash = "";

    return url.toString();
  } catch {
    return null;
  }
}

export function parseBearerWwwAuthenticate(header: string): BearerChallenge | null {
  const raw = header;

  // Minimal, spec-friendly extraction. We intentionally avoid implementing a full
  // RFC 7235 challenge parser; we only care about a subset of Bearer params.
  if (!/\bbearer\b/i.test(raw)) {
    return null;
  }

  const scopeMatch = /\bscope="([^"]*)"/i.exec(raw) ?? /\bscope=([^,\s]+)/i.exec(raw);
  const scope = scopeMatch ? scopeMatch[1] : undefined;

  const resourceMetadataMatch =
    /\bresource_metadata="([^"]*)"/i.exec(raw) ?? /\bresource_metadata=([^,\s]+)/i.exec(raw);

  let resourceMetadataUrl: URL | undefined;
  if (resourceMetadataMatch) {
    try {
      resourceMetadataUrl = new URL(resourceMetadataMatch[1]);
    } catch {
      // Ignore invalid URLs.
    }
  }

  return {
    raw,
    scope,
    resourceMetadataUrl,
  };
}

type BearerChallengeProbeTransport = OAuthFlowBase["transport"];

interface BearerChallengeProbeRequest {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

function getWwwAuthenticateHeader(response: Response): string | null {
  return response.headers.get("www-authenticate") ?? response.headers.get("WWW-Authenticate");
}

function getBearerChallengeProbeRequests(
  transport: BearerChallengeProbeTransport
): BearerChallengeProbeRequest[] {
  const sseRequest: BearerChallengeProbeRequest = {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
    },
  };

  const httpRequest: BearerChallengeProbeRequest = {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    // Mirror the HTTP transport's verb so POST-only MCP endpoints still emit their
    // Bearer challenge, but keep the payload tiny because we only need auth hints.
    body: "{}",
  };

  // Prefer the configured transport's verb first, then fall back to the other
  // remote verb so challenge discovery stays resilient across mixed deployments.
  return transport === "sse" ? [sseRequest, httpRequest] : [httpRequest, sseRequest];
}

export async function probeServerForBearerChallenge(options: {
  serverUrl: string;
  transport: BearerChallengeProbeTransport;
  /** A sign-in passes its abortable fetch, so the probe ends when the flow settles. */
  fetchFn?: FetchLike;
}): Promise<BearerChallenge | null> {
  const fetchFn = options.fetchFn ?? fetch;
  const requestUrl = sanitizeServerUrlForRequest(options.serverUrl);
  if (!requestUrl) {
    return null;
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 5_000);

  try {
    for (const request of getBearerChallengeProbeRequests(options.transport)) {
      try {
        const response = await fetchFn(requestUrl, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: "manual",
          signal: abortController.signal,
        });

        const header = getWwwAuthenticateHeader(response);
        if (!header) {
          continue;
        }

        const challenge = parseBearerWwwAuthenticate(header);
        if (challenge) {
          return challenge;
        }
      } catch {
        if (abortController.signal.aborted) {
          break;
        }
      }
    }

    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Resolve the OAuth scope to request for an authorization flow.
 *
 * The Bearer challenge's `scope=` wins when present. Otherwise we fall back to
 * the Protected Resource Metadata's `scopes_supported` (RFC 9728). The MCP SDK
 * fetches this same metadata to locate the authorization server but ignores its
 * advertised scopes, so without this a server that omits `scope=` from its 401
 * (e.g. Carta) grants only identity scopes and every resource call then fails
 * with a permission error.
 *
 * ponytail: re-fetches the PRM the SDK already fetched internally; the SDK does
 * not expose it, and this is one extra GET during an interactive flow.
 */
export async function resolveOAuthScope(
  challenge: BearerChallenge | null,
  fetchFn: FetchLike = fetch
): Promise<string | undefined> {
  if (challenge?.scope) {
    return challenge.scope;
  }
  if (!challenge?.resourceMetadataUrl) {
    return undefined;
  }
  const scopes = await fetchProtectedResourceScopes(challenge.resourceMetadataUrl, fetchFn);
  return scopes.length > 0 ? scopes.join(" ") : undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SAME_ORIGIN_REDIRECTS = 5;

/** Whether `to` has the scheme, host and port of `from`, or is its https form with both on the default port. */
function isWithinOrigin(from: URL, to: URL): boolean {
  if (from.protocol === to.protocol && from.host === to.host) return true;
  return (
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    from.hostname === to.hostname &&
    !from.port &&
    !to.port
  );
}

/** The URL that a redirect `response` to a request for `from` points at, if it names a parseable one. */
function redirectTarget(from: URL, response: Response): URL | undefined {
  const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
  if (!location) return undefined;
  try {
    return new URL(location, from);
  } catch {
    return undefined;
  }
}

/** Whether a redirect from `from` to `to` stays within the origin and keeps the userinfo. */
function isSameOriginRedirect(from: URL, to: URL): boolean {
  const keepsUserinfo =
    (!to.username && !to.password) ||
    (to.username === from.username && to.password === from.password);
  return keepsUserinfo && isWithinOrigin(from, to);
}

/**
 * GET `url` and follow a redirect only when isSameOriginRedirect allows it.
 * Any other redirect, and a redirect without a parseable Location, comes back
 * as its 3xx response, which callers treat as not ok.
 *
 * Copy of the rule in fetchWithinOrigin from @modelcontextprotocol/client
 * 2.3.0. The SDK uses that function when it fetches this same metadata URL
 * for discovery, so Xum reads the document the SDK reads (#7390). Xum copies
 * it because the SDK does not export it.
 */
async function fetchGetWithinOrigin(
  url: URL,
  fetchFn: FetchLike,
  init: Omit<RequestInit, "method" | "redirect">
): Promise<Response> {
  let current = url;
  for (let followed = 0; ; followed++) {
    const response = await fetchFn(current, { ...init, redirect: "manual" });
    const target = redirectTarget(current, response);
    if (
      !target ||
      followed === MAX_SAME_ORIGIN_REDIRECTS ||
      !isSameOriginRedirect(current, target)
    ) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    current = target;
  }
}

async function fetchProtectedResourceScopes(url: URL, fetchFn: FetchLike): Promise<string[]> {
  try {
    // One timeout covers the whole redirect chain.
    const response = await fetchGetWithinOrigin(url, fetchFn, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      // Includes a redirect that was not followed.
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const json: unknown = await response.json();
    const scopes = isPlainObject(json) ? json.scopes_supported : undefined;
    return Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Parses the legacy @ai-sdk/mcp authorization-server binding fields
 * (authorization_server / token_endpoint) from a stored credentials object.
 *
 * These MUST survive the store round-trip: the legacy @ai-sdk/mcp auth()
 * refused to use a stored refresh_token without them and instead invalidated
 * the tokens and demanded interactive re-login. The official SDK v2 ignores
 * these fields (it stamps `issuer` instead — see MCPOAuthTokens.issuer), but
 * we keep round-tripping them so downgrading Xum does not break token
 * refresh after an app restart.
 */
function parseAuthorizationServerBinding(value: {
  authorization_server?: unknown;
  token_endpoint?: unknown;
}): {
  authorization_server?: string;
  token_endpoint?: string;
} {
  // Defensive: only accept parseable http(s) URLs so a corrupted store value
  // cannot make the SDK's normalizeUrl()/new URL() throw during auth(), and
  // so SDK-invalid schemes (SafeUrlSchema rejects javascript:/data:/vbscript:)
  // are dropped for self-healing instead of surfacing as a metadata mismatch.
  // http(s)-only is stricter than SafeUrlSchema, which is fine: OAuth
  // authorization servers and token endpoints are always fetched over http(s).
  const asUrlString = (raw: unknown): string | undefined => {
    if (typeof raw !== "string" || !URL.canParse(raw)) {
      return undefined;
    }
    const protocol = new URL(raw).protocol;
    return protocol === "http:" || protocol === "https:" ? raw : undefined;
  };

  const authorizationServer = asUrlString(value.authorization_server);
  const tokenEndpoint = asUrlString(value.token_endpoint);

  // The SDK requires both to consider the binding usable; keep the pair atomic.
  if (!authorizationServer || !tokenEndpoint) {
    return {};
  }

  return { authorization_server: authorizationServer, token_endpoint: tokenEndpoint };
}

interface AuthorizationServerBinding {
  authorization_server: string;
  token_endpoint: string;
}

// Discovery is where both legacy binding fields are available for downgrade-compatible saves (#3823).
function deriveAuthorizationServerBinding(
  state: OAuthDiscoveryState | undefined
): AuthorizationServerBinding | undefined {
  const tokenEndpoint = state?.authorizationServerMetadata?.token_endpoint;
  if (!state?.authorizationServerUrl || !tokenEndpoint) {
    return undefined;
  }

  return {
    authorization_server: state.authorizationServerUrl,
    token_endpoint: tokenEndpoint,
  };
}

/** MCPOAuthTokens.requested_scope. */
function parseRequestedScope(value: Record<string, unknown>): { requested_scope?: string } {
  return typeof value.requested_scope === "string"
    ? { requested_scope: value.requested_scope }
    : {};
}

/** The provided-client mark (MCPOAuthClientInformation.provided_by_plugin). */
function parseProvidedMark(value: Record<string, unknown>): { provided_by_plugin?: true } {
  return value.provided_by_plugin === true ? { provided_by_plugin: true } : {};
}

/**
 * Parses the official SDK v2 issuer stamp (SEP-2352 credential/issuer binding)
 * from a stored credentials object. Must survive the store round-trip:
 * dropping it would reactivate the SDK's unstamped-credential warning on every
 * request and defeat issuer binding. Same defensive http(s) validation as
 * parseAuthorizationServerBinding; a corrupted value is dropped for
 * self-healing (the SDK back-stamps on the next save).
 */
function parseIssuerStamp(value: Record<string, unknown>): { issuer?: string } {
  const raw = value.issuer;
  if (typeof raw !== "string" || !URL.canParse(raw)) {
    return {};
  }
  const protocol = new URL(raw).protocol;
  return protocol === "http:" || protocol === "https:" ? { issuer: raw } : {};
}

function parseStoredCredentials(value: unknown): MCPOAuthStoredCredentials | null {
  if (!isPlainObject(value)) {
    return null;
  }

  const serverUrlRaw = typeof value.serverUrl === "string" ? value.serverUrl : null;
  const updatedAtMs = typeof value.updatedAtMs === "number" ? value.updatedAtMs : null;

  if (!serverUrlRaw || updatedAtMs === null || !Number.isFinite(updatedAtMs)) {
    return null;
  }

  const serverUrl = normalizeServerUrlForComparison(serverUrlRaw);
  if (!serverUrl) {
    return null;
  }

  const clientInformationRaw = value.clientInformation;
  const clientInformation: MCPOAuthClientInformation | undefined = isPlainObject(
    clientInformationRaw
  )
    ? {
        client_id:
          typeof clientInformationRaw.client_id === "string" ? clientInformationRaw.client_id : "",
        client_secret:
          typeof clientInformationRaw.client_secret === "string"
            ? clientInformationRaw.client_secret
            : undefined,
        // A dynamically registered client's method: plugin endpoint metadata advertises no
        // supported methods, so without it the SDK falls back to client_secret_basic.
        token_endpoint_auth_method:
          typeof clientInformationRaw.token_endpoint_auth_method === "string"
            ? clientInformationRaw.token_endpoint_auth_method
            : undefined,
        client_id_issued_at:
          typeof clientInformationRaw.client_id_issued_at === "number"
            ? clientInformationRaw.client_id_issued_at
            : undefined,
        client_secret_expires_at:
          typeof clientInformationRaw.client_secret_expires_at === "number"
            ? clientInformationRaw.client_secret_expires_at
            : undefined,
        ...parseAuthorizationServerBinding(clientInformationRaw),
        ...parseIssuerStamp(clientInformationRaw),
        ...parseProvidedMark(clientInformationRaw),
      }
    : undefined;

  if (clientInformation && !clientInformation.client_id) {
    // client_id is required if the object is present.
    return null;
  }

  const tokensRaw = value.tokens;
  const tokens: MCPOAuthTokens | undefined = isPlainObject(tokensRaw)
    ? {
        access_token: typeof tokensRaw.access_token === "string" ? tokensRaw.access_token : "",
        id_token: typeof tokensRaw.id_token === "string" ? tokensRaw.id_token : undefined,
        token_type: typeof tokensRaw.token_type === "string" ? tokensRaw.token_type : "",
        expires_in: typeof tokensRaw.expires_in === "number" ? tokensRaw.expires_in : undefined,
        scope: typeof tokensRaw.scope === "string" ? tokensRaw.scope : undefined,
        ...parseRequestedScope(tokensRaw),
        refresh_token:
          typeof tokensRaw.refresh_token === "string" ? tokensRaw.refresh_token : undefined,
        ...parseAuthorizationServerBinding(tokensRaw),
        ...parseIssuerStamp(tokensRaw),
      }
    : undefined;

  if (tokens && (!tokens.access_token || !tokens.token_type)) {
    return null;
  }

  return {
    serverUrl,
    clientInformation,
    tokens,
    updatedAtMs,
  };
}

function parseStoreFile(raw: string): McpOauthStoreFileV1 | McpOauthStoreFileV2 | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      return null;
    }

    const version = parsed.version;
    if (version !== 1 && version !== 2) {
      return null;
    }

    const entriesRaw = parsed.entries;
    if (!isPlainObject(entriesRaw)) {
      return null;
    }

    if (version === 1) {
      const entries: Record<string, Record<string, MCPOAuthStoredCredentials>> = {};

      for (const [projectPath, byServerRaw] of Object.entries(entriesRaw)) {
        if (!isPlainObject(byServerRaw)) {
          continue;
        }

        const byServer: Record<string, MCPOAuthStoredCredentials> = {};

        for (const [serverName, credRaw] of Object.entries(byServerRaw)) {
          const creds = parseStoredCredentials(credRaw);
          if (!creds) {
            continue;
          }

          byServer[serverName] = creds;
        }

        if (Object.keys(byServer).length > 0) {
          entries[projectPath] = byServer;
        }
      }

      return { version: 1, entries };
    }

    // v2
    const entries: Record<string, MCPOAuthStoredCredentials> = {};

    for (const credRaw of Object.values(entriesRaw)) {
      const creds = parseStoredCredentials(credRaw);
      if (!creds) {
        continue;
      }

      const serverUrlKey = creds.serverUrl;
      const existing = entries[serverUrlKey];

      if (!existing || creds.updatedAtMs > existing.updatedAtMs) {
        entries[serverUrlKey] = creds;
      }
    }

    return { version: 2, entries };
  } catch {
    return null;
  }
}

function migrateStoreV1ToV2(store: McpOauthStoreFileV1): McpOauthStoreFileV2 {
  const entries: Record<string, MCPOAuthStoredCredentials> = {};

  for (const byServer of Object.values(store.entries)) {
    for (const creds of Object.values(byServer)) {
      const serverUrlKey = normalizeServerUrlForComparison(creds.serverUrl);
      if (!serverUrlKey) {
        continue;
      }

      const existing = entries[serverUrlKey];
      if (!existing || creds.updatedAtMs > existing.updatedAtMs) {
        entries[serverUrlKey] = {
          ...creds,
          serverUrl: serverUrlKey,
        };
      }
    }
  }

  return { version: 2, entries };
}

export class McpOauthService {
  private readonly storeFilePath: string;
  private readonly storeLock = new MutexMap<string>();
  private store: McpOauthStoreFile | null = null;

  private readonly desktopFlows = new Map<string, DesktopFlow>();
  private readonly serverFlows = new Map<string, ServerFlow>();
  /**
   * Cancels that named a caller flow ID before its flow was registered (the start still
   * resolved the server config or bound the listener), keyed by ID with the cancel time.
   * The start refuses such a flow at registration (#6565).
   */
  private readonly preCancelledFlowIds = new Map<string, number>();
  /** Caller flow IDs of starts that run but have not registered a flow yet. */
  private readonly startingFlowIds = new Set<string>();
  /**
   * Self-hosted document URLs that running probes wait for (probeFlowClientDocument), not a
   * count of every serve: the document route is unauthenticated, so requests with made-up Host
   * headers must not grow this.
   */
  private readonly documentServeWatchers = new Set<{ url: string; served: boolean }>();
  /** Renewals under way, by server URL and the bearer the server refused (renewGrant). */
  private readonly renewals = new Map<string, Promise<void>>();
  /** How often this process renewed the grant of each server (bearerOf). */
  private readonly renewed = new Map<string, number>();
  /** Set while new renewals must wait (withoutRenewals). */
  private renewalsPaused: Promise<void> | undefined;
  /** Called after a save, which can leave new secrets in the store file. */
  onCredentialsSaved: () => void = () => undefined;
  private readonly telemetryService?: TelemetryService;
  /** Sends the client document probe (probeClientDocument). */
  private readonly probeStatus: PinnedHttpsStatusProbe;

  constructor(
    private readonly config: Config,
    private readonly mcpConfigService: MCPConfigService,
    private readonly windowService?: WindowService,
    telemetryService?: TelemetryService,
    options: {
      /**
       * Test seam for the loopback http fixture servers, which the production probe refuses.
       * Production keeps the default, the SSRF-guarded pinnedHttpsStatusProbe.
       */
      probeStatus?: PinnedHttpsStatusProbe;
    } = {}
  ) {
    this.telemetryService = telemetryService;
    this.storeFilePath = path.join(config.rootDir, STORE_FILE_NAME);
    this.probeStatus = options.probeStatus ?? pinnedHttpsStatusProbe;
  }

  async dispose(): Promise<void> {
    // Best-effort: cancel all in-flight flows.
    const desktopFlowIds = [...this.desktopFlows.keys()];
    const serverFlowIds = [...this.serverFlows.keys()];

    await Promise.all([
      ...desktopFlowIds.map((id) => this.finishDesktopFlow(id, Err("App shutting down"))),
      ...serverFlowIds.map((id) => this.finishServerFlow(id, Err("App shutting down"))),
    ]);

    for (const flow of this.desktopFlows.values()) {
      clearTimeout(flow.timeout);
      if (flow.cleanupTimeout !== null) {
        clearTimeout(flow.cleanupTimeout);
      }
    }

    for (const flow of this.serverFlows.values()) {
      clearTimeout(flow.timeout);
      if (flow.cleanupTimeout !== null) {
        clearTimeout(flow.cleanupTimeout);
      }
    }

    this.desktopFlows.clear();
    this.serverFlows.clear();
  }

  async startDesktopFlowForApi(input: {
    projectPath?: string;
    serverName: string;
    pendingServer?: MCPOAuthPendingServerConfig;
    /** Caller-generated, so Cancel reaches the flow while it starts (#6565). */
    flowId?: string;
  }): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    return this.startDesktopFlow({
      ...input,
      projectPath: input.projectPath ?? this.config.rootDir,
    });
  }

  async startServerFlowForApi(
    input: {
      projectPath?: string;
      serverName: string;
      pendingServer?: MCPOAuthPendingServerConfig;
      /** See startDesktopFlowForApi. */
      flowId?: string;
    },
    headers?: IncomingHttpHeaders
  ): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    const projectPath = input.projectPath ?? this.config.rootDir;
    const origin = requestOrigin(headers);
    if (origin === undefined) {
      return Err("Missing Host header");
    }
    const redirectUri = `${origin}${MCP_OAUTH_SERVER_CALLBACK_PATH}`;
    return this.startServerFlow({ ...input, projectPath, redirectUri });
  }

  /**
   * The client ID metadata document this Xum server serves at
   * SELF_HOSTED_CLIENT_METADATA_PATH for the request's public origin, or undefined (404) when
   * a sign-in from that origin has no self-hosted document. An authorization server fetches
   * it, without a Xum token, while it checks a server-mode sign-in's authorization request.
   * It holds no secret. The origin is the one this request was sent to (Host or the proxy's
   * headers): an authorization server may send its own Origin header, which names it, not Xum.
   */
  serveClientMetadataDocument(headers: IncomingHttpHeaders): ClientMetadataDocument | undefined {
    const origin = forwardedOrigin(headers);
    const document = origin === undefined ? undefined : selfHostedClientMetadataDocument(origin);
    for (const watcher of this.documentServeWatchers) {
      if (watcher.url === document?.client_id) watcher.served = true;
    }
    return document;
  }

  async getProjectAuthStatus(input: {
    projectPath: string;
    serverName: string;
  }): Promise<MCPOAuthAuthStatus> {
    const servers = await this.mcpConfigService.listServers(
      input.projectPath,
      isProjectTrusted(this.config, input.projectPath)
    );
    const server = getOwn(servers, input.serverName);
    if (!server || server.transport === "stdio") {
      return { isLoggedIn: false, hasRefreshToken: false };
    }
    return this.getAuthStatus({
      serverUrl: server.url,
      ...(server.oauth !== undefined ? { oauth: server.oauth } : {}),
    });
  }

  /**
   * Settings (global scope): with `serverName`, the configured server's plugin OAuth settings
   * apply, so tokens of another client read as signed out like they do at connect time.
   */
  async getAuthStatusForApi(input: {
    serverUrl: string;
    serverName?: string;
  }): Promise<MCPOAuthAuthStatus> {
    if (input.serverName === undefined) return this.getAuthStatus({ serverUrl: input.serverUrl });
    const servers = await this.mcpConfigService.listServers(
      this.config.rootDir,
      isProjectTrusted(this.config, this.config.rootDir)
    );
    const server = getOwn(servers, input.serverName);
    const oauth =
      server !== undefined &&
      server.transport !== "stdio" &&
      normalizeServerUrlForComparison(server.url) ===
        normalizeServerUrlForComparison(input.serverUrl)
        ? server.oauth
        : undefined;
    return this.getAuthStatus({
      serverUrl: input.serverUrl,
      ...(oauth !== undefined ? { oauth } : {}),
    });
  }

  async logoutProjectServer(input: {
    projectPath: string;
    serverName: string;
  }): Promise<Result<void, string>> {
    const servers = await this.mcpConfigService.listServers(
      input.projectPath,
      isProjectTrusted(this.config, input.projectPath)
    );
    const server = getOwn(servers, input.serverName);
    if (!server || server.transport === "stdio") {
      return Ok(undefined);
    }
    return this.logout({ serverUrl: server.url });
  }
  async getAuthStatus(input: {
    serverUrl: string;
    /** Plugin OAuth settings: tokens issued to another client read as signed out. */
    oauth?: MCPServerOAuthConfig;
  }): Promise<MCPOAuthAuthStatus> {
    const normalizedServerUrl = normalizeServerUrlForComparison(input.serverUrl);
    if (!normalizedServerUrl) {
      return { isLoggedIn: false, hasRefreshToken: false };
    }

    const creds = await this.getValidStoredCredentials({ serverUrl: normalizedServerUrl });

    // The same guard as getAuthProviderForServer: status must not say "Logged in" for tokens
    // the connection will not use.
    const tokens = storedClientMatches(creds, input.oauth) ? creds?.tokens : undefined;
    return {
      serverUrl: normalizedServerUrl,
      isLoggedIn: Boolean(tokens),
      hasRefreshToken: Boolean(tokens?.refresh_token),
      scope: tokens?.scope,
      updatedAtMs: creds?.updatedAtMs,
      ...this.insufficientScopeFields(normalizedServerUrl, Boolean(tokens)),
    };
  }

  /** The prompt scopes of a signed-in server (see insufficientScopes). */
  private insufficientScopeFields(
    key: string,
    signedIn: boolean
  ): { insufficientScopes?: string[] } {
    const scopes = signedIn ? this.insufficientScopes.get(key) : undefined;
    return scopes !== undefined ? { insufficientScopes: scopes } : {};
  }

  /**
   * Scope names a server asked for in a 403 `insufficient_scope` answer, per credential key
   * (#6622). The stored tokens stay (tools that need less keep working). Settings → MCP shows a
   * sign-in prompt that names these scopes until a new sign-in or a sign-out. In memory only: a
   * restart shows the prompt again on the next refused request.
   */
  private readonly insufficientScopes = new Map<string, string[]>();

  /** A new interactive sign-in asked for the scopes again: the prompt starts over (#6622). */
  private endInsufficientScopePrompt(
    saved: boolean,
    input: { serverUrl: string; flowGeneration?: number }
  ): void {
    if (saved && input.flowGeneration !== undefined)
      this.insufficientScopes.delete(input.serverUrl);
  }

  /** Records a 403 `insufficient_scope` answer (scopes are already sanitized). */
  recordInsufficientScope(input: { serverUrl: string; scopes: string[] }): void {
    const key = normalizeServerUrlForComparison(input.serverUrl);
    if (!key) return;
    this.insufficientScopes.set(key, input.scopes);
    // Mounted Settings rows refresh on this signal: a 403 changes nothing they would otherwise see.
    for (const listener of this.insufficientScopeListeners) listener(key);
  }

  private readonly insufficientScopeListeners = new Set<(key: string) => void>();

  /**
   * Notifies with the credential key (the `serverUrl` of getAuthStatus) when a refused request
   * records a sign-in prompt (#6739); returns an unsubscribe.
   */
  onInsufficientScope(listener: (key: string) => void): () => void {
    this.insufficientScopeListeners.add(listener);
    return () => this.insufficientScopeListeners.delete(listener);
  }

  /** The credential keys that have a sign-in prompt now (replayed to a new subscriber). */
  insufficientScopeKeys(): string[] {
    return [...this.insufficientScopes.keys()];
  }

  /**
   * Sign-outs per credential key. Settling a flow does not stop a token exchange already in
   * flight, so each flow remembers the generation it started under, and its saves are dropped
   * (inside the store lock) once a sign-out bumped it.
   */
  private readonly signOutGenerations = new Map<string, number>();

  private signOutGeneration(serverUrlForStoreKey: string): number {
    return this.signOutGenerations.get(serverUrlForStoreKey) ?? 0;
  }

  /** True (and logged) when a sign-out happened after the flow started. */
  private isStaleFlowSave(serverUrl: string, flowGeneration: number | undefined): boolean {
    if (flowGeneration === undefined || flowGeneration === this.signOutGeneration(serverUrl))
      return false;
    log.info("[MCP OAuth] Dropping credentials of a flow started before a sign-out", { serverUrl });
    return true;
  }

  /** The credential-store key of a server URL (null for an invalid URL). */
  credentialKey(serverUrl: string): string | null {
    return normalizeServerUrlForComparison(serverUrl);
  }

  async logout(input: { serverUrl: string }): Promise<Result<void, string>> {
    const normalizedServerUrl = normalizeServerUrlForComparison(input.serverUrl);
    if (!normalizedServerUrl) {
      return Ok(undefined);
    }
    // Before any await: an exchange already past its settled check must not save either.
    this.signOutGenerations.set(
      normalizedServerUrl,
      this.signOutGeneration(normalizedServerUrl) + 1
    );
    // A flow started before the sign-out must not save its credentials back.
    await Promise.all([
      ...[...this.desktopFlows]
        .filter(([, flow]) => flow.serverUrlForStoreKey === normalizedServerUrl)
        .map(([id]) => this.finishDesktopFlow(id, Err("Signed out"))),
      ...[...this.serverFlows]
        .filter(([, flow]) => flow.serverUrlForStoreKey === normalizedServerUrl)
        .map(([id]) => this.finishServerFlow(id, Err("Signed out"))),
    ]);

    try {
      await this.storeLock.withLock(this.storeFilePath, async () => {
        const store = await this.ensureStoreLoadedLocked();
        if (!store.entries[normalizedServerUrl]) {
          return;
        }

        delete store.entries[normalizedServerUrl];
        await this.persistStoreLocked(store);
      });

      // After the store write: a failed sign-out keeps the token, so it keeps the prompt too.
      this.insufficientScopes.delete(normalizedServerUrl);
      return Ok(undefined);
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(message);
    }
  }

  /**
   * The provider of one connection (an MCP HTTP/SSE transport) to a signed-in server, or
   * undefined when signed out. A connection only presents the stored bearer; when the server
   * refuses it, the service renews the grant (renewGrant), never the connection on its own.
   *
   * Critical: this must never trigger user-interactive auth in the background.
   */
  async getAuthProviderForServer(input: {
    serverUrl: string;
    serverName?: string;
    /** Plugin OAuth settings of this server (for token refresh). */
    oauth?: MCPServerOAuthConfig;
  }): Promise<AuthProvider | undefined> {
    const normalizedServerUrl = normalizeServerUrlForComparison(input.serverUrl);
    if (!normalizedServerUrl) {
      return undefined;
    }

    const creds = await this.getValidStoredCredentials({ serverUrl: normalizedServerUrl });

    if (!creds?.tokens || !creds.clientInformation) {
      return undefined;
    }
    // Tokens of another client: signed out for this plugin server.
    if (!storedClientMatches(creds, input.oauth)) {
      return undefined;
    }

    // The SDK does not say which bearer a 401 refused: it is the one this connection sent last.
    let presented: string | undefined;
    return {
      token: async () => {
        const tokens = await this.readMatchingTokens(normalizedServerUrl, input.oauth);
        presented = this.bearerOf(normalizedServerUrl, tokens);
        return tokens?.access_token;
      },
      onUnauthorized: (unauthorized) =>
        this.renewGrant({
          serverUrl: normalizedServerUrl,
          oauth: input.oauth,
          refused: presented,
          unauthorized,
        }),
    };
  }

  /**
   * Used by MCPServerManager caching to restart servers when auth state changes.
   */
  async hasAuthTokens(input: {
    serverUrl: string;
    /** Plugin OAuth settings: the same client check as getAuthProviderForServer. */
    oauth?: MCPServerOAuthConfig;
  }): Promise<boolean> {
    const normalizedServerUrl = normalizeServerUrlForComparison(input.serverUrl);
    if (!normalizedServerUrl) {
      return false;
    }

    const creds = await this.getValidStoredCredentials({ serverUrl: normalizedServerUrl });
    return Boolean(
      creds?.tokens && creds.clientInformation && storedClientMatches(creds, input.oauth)
    );
  }

  private async resolveServerForOauthFlow(input: {
    projectPath: string;
    serverName: string;
    pendingServer?: MCPOAuthPendingServerConfig;
  }): Promise<Result<OAuthFlowServer, string>> {
    if (input.pendingServer) {
      // Defensive: pendingServer comes from user input (add-server form), so validate.
      const transport = input.pendingServer.transport;
      if (transport !== "http" && transport !== "sse" && transport !== "auto") {
        return Err("OAuth is only supported for remote (http/sse) MCP servers");
      }

      const serverUrlForDiscovery = sanitizeServerUrlForRequest(input.pendingServer.url);
      if (!serverUrlForDiscovery) {
        return Err("Invalid MCP server URL");
      }

      const serverUrlForStoreKey = normalizeServerUrlForComparison(serverUrlForDiscovery);
      if (!serverUrlForStoreKey) {
        return Err("Invalid MCP server URL");
      }

      return Ok({ serverUrlForDiscovery, serverUrlForStoreKey, transport });
    }

    const servers = await this.mcpConfigService.listServers(
      input.projectPath,
      isProjectTrusted(this.config, input.projectPath)
    );
    const server = getOwn(servers, input.serverName);
    if (!server) {
      return Err("MCP server not found");
    }

    if (server.transport === "stdio") {
      return Err("OAuth is only supported for remote (http/sse) MCP servers");
    }

    const serverUrlForDiscovery = sanitizeServerUrlForRequest(server.url);
    if (!serverUrlForDiscovery) {
      return Err("Invalid MCP server URL");
    }

    const serverUrlForStoreKey = normalizeServerUrlForComparison(serverUrlForDiscovery);
    if (!serverUrlForStoreKey) {
      return Err("Invalid MCP server URL");
    }

    return Ok({
      serverUrlForDiscovery,
      serverUrlForStoreKey,
      transport: server.transport,
      ...(server.oauth !== undefined ? { oauth: server.oauth } : {}),
    });
  }

  /** A desktop callback with another flow's state: answers 400 and fails a started flow. */
  private rejectDesktopState(flowId: string, res: http.ServerResponse): void {
    res.statusCode = 400;
    res.setHeader("Content-Type", "text/html");
    res.end("<h1>Invalid OAuth state</h1>");

    // Strict state validation: if we receive an OAuth callback that doesn't
    // match the active flow state, fail the flow rather than waiting for a timeout.
    //
    // Note: We only fail once the flow has an authorizeUrl to avoid cancelling
    // due to unrelated localhost probes against the ephemeral loopback port.
    const flow = this.desktopFlows.get(flowId);
    if (flow?.authorizeUrl && !flow?.settled) {
      void this.finishDesktopFlow(flowId, Err("Invalid OAuth state"));
    }
  }

  /** The desktop flow's loopback listener: only GET /callback with the flow's state counts. */
  private handleDesktopRequest(
    flowId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const reqUrl = req.url ?? "/";
    const url = new URL(reqUrl, "http://localhost");

    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }

    if (url.searchParams.get("state") !== flowId) {
      this.rejectDesktopState(flowId, res);
      return;
    }

    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description") ?? undefined;
    const iss = url.searchParams.get("iss");

    void this.handleDesktopCallback({
      flowId,
      code,
      iss,
      error,
      errorDescription,
      res,
    });
  }

  async startDesktopFlow(input: {
    projectPath: string;
    serverName: string;
    pendingServer?: MCPOAuthPendingServerConfig;
    flowId?: string;
  }): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    return this.withReservedFlowId(input.flowId, (flowId) => this.launchDesktopFlow(input, flowId));
  }

  private async launchDesktopFlow(
    input: { projectPath: string; serverName: string; pendingServer?: MCPOAuthPendingServerConfig },
    flowId: string
  ): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    const server = await this.prepareFlowStart(input, flowId);
    if (!server.success) return server;

    const { promise: resultPromise, resolve: resolveResult } =
      createDeferred<Result<void, string>>();

    const serverListener = http.createServer((req, res) =>
      this.handleDesktopRequest(flowId, req, res)
    );

    try {
      await new Promise<void>((resolve, reject) => {
        serverListener.once("error", reject);
        serverListener.listen(0, "127.0.0.1", () => resolve());
      });
    } catch (error) {
      const message = getErrorMessage(error);
      return Err(`Failed to start OAuth callback listener: ${message}`);
    }

    const address = serverListener.address();
    if (!address || typeof address === "string") {
      await closeServer(serverListener).catch(() => undefined);
      return Err("Failed to determine OAuth callback listener port");
    }

    const redirectUri = `http://127.0.0.1:${address.port}/callback`;
    if (this.takePreCancel(flowId)) {
      await closeServer(serverListener).catch(() => undefined);
      return Err(OAUTH_FLOW_CANCELLED);
    }

    // Register the flow and start its deadline before any network request, so the deadline,
    // Cancel and a sign-out also end a stalled discovery (#6164).
    const flow: DesktopFlow = {
      ...this.newFlowBase(flowId, input, server.data, redirectUri),
      server: serverListener,
      timeout: setTimeout(() => {
        void this.finishDesktopFlow(flowId, Err("Timed out waiting for OAuth callback"));
      }, DEFAULT_DESKTOP_TIMEOUT_MS),
      resultPromise,
      resolveResult,
    };
    this.desktopFlows.set(flowId, flow);

    const started = await this.beginAuthorization(flow, server.data.oauth);
    if (!started.success) {
      await this.finishDesktopFlow(flowId, started);
      return started;
    }
    log.debug("[MCP OAuth] Desktop flow started", {
      flowId,
      projectPath: flow.projectPath,
      serverName: input.serverName,
    });
    return Ok({ flowId, authorizeUrl: flow.authorizeUrl, redirectUri });
  }

  /** The fields every new flow starts with (the plugin fields are filled in by discovery). */
  private newFlowBase(
    flowId: string,
    input: { projectPath: string; serverName: string },
    server: {
      serverUrlForDiscovery: string;
      serverUrlForStoreKey: string;
      transport: OAuthFlowBase["transport"];
    },
    redirectUri: string
  ): Omit<OAuthFlowBase, "timeout" | "resultPromise" | "resolveResult"> {
    return {
      flowId,
      projectPath: normalizeProjectPathKey(input.projectPath),
      serverName: input.serverName,
      serverUrlForDiscovery: server.serverUrlForDiscovery,
      serverUrlForStoreKey: server.serverUrlForStoreKey,
      transport: server.transport,
      startedAtMs: Date.now(),
      clientInformation: null,
      authorizeUrl: "",
      redirectUri,
      state: flowId,
      discoveryState: undefined,
      codeVerifier: null,
      cleanupTimeout: null,
      settled: false,
      startReported: false,
      signOutGeneration: this.signOutGeneration(server.serverUrlForStoreKey),
      startAbort: new AbortController(),
    };
  }

  /**
   * Probes and discovers for a registered flow, then runs the SDK's authorization start.
   * Every request ends when the flow settles (deadline, Cancel, sign-out, shutdown); the result
   * is then the settled one. The probe and the scope lookup also keep their own 5 s timeouts.
   */
  private async beginAuthorization(
    flow: OAuthFlowBase,
    oauth: MCPServerOAuthConfig | undefined
  ): Promise<Result<void, string>> {
    const fetchFn = abortableFetch(flow.startAbort.signal);
    try {
      // Best-effort probe for OAuth hints (scope/resource_metadata). If it fails,
      // the MCP SDK can still fall back to well-known discovery.
      const challenge = await probeServerForBearerChallenge({
        serverUrl: flow.serverUrlForDiscovery,
        transport: flow.transport,
        fetchFn,
      });
      flow.resourceMetadataUrl = challenge?.resourceMetadataUrl;
      Object.assign(
        flow,
        await this.pluginFlowFields(oauth, challenge, flow.serverUrlForDiscovery, fetchFn)
      );
      if (flow.settled) return await flow.resultPromise;

      flow.startReported = this.captureTelemetry({
        event: "mcp_oauth_flow_started",
        properties: {
          transport: flow.transport,
          has_scope_hint: Boolean(flow.scope),
          has_resource_metadata_hint: Boolean(flow.resourceMetadataUrl),
        },
      });

      // Force a user-interactive flow by not exposing existing tokens.
      const result = await auth(this.createFlowProvider(flow), {
        serverUrl: flow.serverUrlForDiscovery,
        scope: flow.scope,
        resourceMetadataUrl: flow.resourceMetadataUrl,
        fetchFn,
      });
      if (flow.settled) return await flow.resultPromise;
      // If auth() completes without redirecting the user, treat it as a failure
      // and tear down the flow.
      return result === "REDIRECT" && flow.authorizeUrl
        ? Ok(undefined)
        : Err("Failed to start OAuth authorization");
    } catch (error) {
      return flow.settled ? await flow.resultPromise : Err(getErrorMessage(error));
    }
  }

  async waitForDesktopFlow(
    flowId: string,
    opts?: { timeoutMs?: number }
  ): Promise<Result<void, string>> {
    const flow = this.desktopFlows.get(flowId);
    if (!flow) {
      return Err("OAuth flow not found");
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_DESKTOP_TIMEOUT_MS;

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<Result<void, string>>((resolve) => {
      timeoutHandle = setTimeout(() => {
        resolve(Err("Timed out waiting for OAuth callback"));
      }, timeoutMs);
    });

    const result = await Promise.race([flow.resultPromise, timeoutPromise]);

    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
    }

    if (!result.success) {
      void this.finishDesktopFlow(flowId, result);
    }

    return result;
  }

  async cancelDesktopFlow(flowId: string): Promise<void> {
    const flow = this.desktopFlows.get(flowId);
    if (!flow) return this.recordPreCancel(flowId);

    log.debug("[MCP OAuth] Desktop flow cancelled", { flowId });
    await this.finishDesktopFlow(flowId, Err(OAUTH_FLOW_CANCELLED));
  }

  /**
   * Runs a sign-in start with its flow ID reserved: two starts that send the same caller ID
   * cannot both pass the availability check while their server lookups run (#6565). Once the
   * start returns, its flow (if any) is in desktopFlows or serverFlows.
   */
  private async withReservedFlowId<T>(
    callerFlowId: string | undefined,
    run: (flowId: string) => Promise<Result<T, string>>
  ): Promise<Result<T, string>> {
    const claimed = this.claimFlowId(callerFlowId);
    if (!claimed.success) return claimed;
    this.startingFlowIds.add(claimed.data);
    try {
      return await run(claimed.data);
    } finally {
      this.startingFlowIds.delete(claimed.data);
    }
  }

  /**
   * The server of a new sign-in. A Cancel that named the flow's ID while the server lookup ran
   * refuses the start (see preCancelledFlowIds).
   */
  private async prepareFlowStart(
    input: { projectPath: string; serverName: string; pendingServer?: MCPOAuthPendingServerConfig },
    flowId: string
  ): Promise<Result<OAuthFlowServer, string>> {
    const server = await this.resolveServerForOauthFlow(input);
    if (!server.success) return server;
    return this.takePreCancel(flowId) ? Err(OAUTH_FLOW_CANCELLED) : server;
  }

  /** The caller's flow ID (validated and unused), or a new one when the caller sent none. */
  private claimFlowId(flowId: string | undefined): Result<string, string> {
    if (flowId === undefined) return Ok(crypto.randomUUID());
    if (!CALLER_FLOW_ID_PATTERN.test(flowId)) return Err("Invalid OAuth flow ID");
    const inUse =
      this.startingFlowIds.has(flowId) ||
      this.desktopFlows.has(flowId) ||
      this.serverFlows.has(flowId);
    return inUse ? Err("OAuth flow ID already in use") : Ok(flowId);
  }

  /** Remembers a Cancel for a flow that is still starting (see preCancelledFlowIds). */
  private recordPreCancel(flowId: string): void {
    if (!CALLER_FLOW_ID_PATTERN.test(flowId)) return;
    this.prunePreCancels();
    // Bounded: a Cancel burst for IDs that never start must not grow the map without limit.
    const oldest = this.preCancelledFlowIds.keys().next();
    if (this.preCancelledFlowIds.size >= MAX_PRE_CANCELLED_FLOWS && !oldest.done)
      this.preCancelledFlowIds.delete(oldest.value);
    this.preCancelledFlowIds.set(flowId, Date.now());
  }

  /** True (and consumes the record) when a Cancel named `flowId` within the flow deadline. */
  private takePreCancel(flowId: string): boolean {
    this.prunePreCancels();
    return this.preCancelledFlowIds.delete(flowId);
  }

  /** Drops pre-cancel records older than the longest flow deadline. */
  private prunePreCancels(): void {
    const cutoff = Date.now() - DEFAULT_SERVER_TIMEOUT_MS;
    for (const [id, cancelledAt] of this.preCancelledFlowIds) {
      if (cancelledAt < cutoff) this.preCancelledFlowIds.delete(id);
    }
  }

  async startServerFlow(input: {
    projectPath: string;
    serverName: string;
    redirectUri: string;
    pendingServer?: MCPOAuthPendingServerConfig;
    flowId?: string;
  }): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    return this.withReservedFlowId(input.flowId, (flowId) => this.launchServerFlow(input, flowId));
  }

  private async launchServerFlow(
    input: {
      projectPath: string;
      serverName: string;
      redirectUri: string;
      pendingServer?: MCPOAuthPendingServerConfig;
    },
    flowId: string
  ): Promise<Result<{ flowId: string; authorizeUrl: string; redirectUri: string }, string>> {
    const server = await this.prepareFlowStart(input, flowId);
    if (!server.success) return server;

    let redirectUri: URL;
    try {
      redirectUri = new URL(input.redirectUri);
    } catch {
      return Err("Invalid OAuth redirect URI");
    }

    if (redirectUri.protocol !== "http:" && redirectUri.protocol !== "https:") {
      return Err("OAuth redirect URI must be http(s)");
    }

    const { promise: resultPromise, resolve: resolveResult } =
      createDeferred<Result<void, string>>();

    // Registered before any network request, like the desktop flow (#6164).
    const flow: ServerFlow = {
      ...this.newFlowBase(flowId, input, server.data, redirectUri.toString()),
      timeout: setTimeout(() => {
        void this.finishServerFlow(flowId, Err("Timed out waiting for OAuth callback"));
      }, DEFAULT_SERVER_TIMEOUT_MS),
      resultPromise,
      resolveResult,
    };
    this.serverFlows.set(flowId, flow);

    const started = await this.beginAuthorization(flow, server.data.oauth);
    if (!started.success) {
      await this.finishServerFlow(flowId, started);
      return started;
    }
    log.debug("[MCP OAuth] Server flow started", {
      flowId,
      projectPath: flow.projectPath,
      serverName: input.serverName,
    });
    return Ok({ flowId, authorizeUrl: flow.authorizeUrl, redirectUri: flow.redirectUri });
  }

  async waitForServerFlow(
    flowId: string,
    opts?: { timeoutMs?: number }
  ): Promise<Result<void, string>> {
    const flow = this.serverFlows.get(flowId);
    if (!flow) {
      return Err("OAuth flow not found");
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_SERVER_TIMEOUT_MS;

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<Result<void, string>>((resolve) => {
      timeoutHandle = setTimeout(() => {
        resolve(Err("Timed out waiting for OAuth callback"));
      }, timeoutMs);
    });

    const result = await Promise.race([flow.resultPromise, timeoutPromise]);

    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
    }

    if (!result.success) {
      void this.finishServerFlow(flowId, result);
    }

    return result;
  }

  async cancelServerFlow(flowId: string): Promise<void> {
    const flow = this.serverFlows.get(flowId);
    if (!flow) return this.recordPreCancel(flowId);

    log.debug("[MCP OAuth] Server flow cancelled", { flowId });
    await this.finishServerFlow(flowId, Err(OAUTH_FLOW_CANCELLED));
  }

  async handleServerCallbackAndExchange(input: {
    state: string | null;
    code: string | null;
    iss?: string | null;
    error: string | null;
    errorDescription?: string;
  }): Promise<Result<void, string>> {
    const state = input.state;
    if (!state) {
      return Err("Missing OAuth state");
    }

    // The whole state must be the one the flow sent: a relay state also names this server's
    // origin, and a callback that names another origin is not this sign-in's.
    const flow = this.serverFlows.get(flowIdOfState(state));
    if (flow?.state !== state) {
      return Err("Unknown OAuth state");
    }

    if (flow.settled) {
      return Err("OAuth flow already completed");
    }

    log.debug("[MCP OAuth] Server callback received", { flowId: flow.flowId });

    const result = await this.exchangeAuthorizationCode(flow, {
      code: input.code,
      iss: input.iss,
      error: input.error,
      errorDescription: input.errorDescription,
    });

    await this.finishServerFlow(flow.flowId, result);

    return result;
  }

  /** False when capture threw (see OAuthFlowBase.startReported). */
  private captureTelemetry(payload: Parameters<TelemetryService["capture"]>[0]): boolean {
    try {
      this.telemetryService?.capture(payload);
      return true;
    } catch (error) {
      // Telemetry must never block or crash OAuth flows.
      log.debug("[MCP OAuth] Failed to capture telemetry", { error });
      return false;
    }
  }

  private getOAuthFlowErrorCategory(
    error: string
  ): "timeout" | "cancelled" | "state_mismatch" | "provider_error" | "unknown" {
    const lower = error.toLowerCase();

    if (lower.includes("timed out")) {
      return "timeout";
    }

    if (lower.includes("cancelled")) {
      return "cancelled";
    }

    if (lower.includes("invalid oauth state")) {
      return "state_mismatch";
    }

    if (lower.includes("oauth")) {
      return "provider_error";
    }

    return "unknown";
  }

  /** Scope, discovery state and plugin client for a new flow. */
  private async pluginFlowFields(
    config: MCPServerOAuthConfig | undefined,
    challenge: BearerChallenge | null,
    serverUrlForDiscovery: string,
    fetchFn: FetchLike
  ): Promise<Pick<OAuthFlowBase, "scope" | "discoveryState" | "plugin">> {
    const scope = await resolveOAuthScope(challenge, fetchFn);
    if (config === undefined) return { scope, discoveryState: undefined };
    const clientSecret = await readClientSecret(config);
    return {
      scope: resolvePluginScope(config, scope),
      discoveryState: await pluginFlowDiscoveryState(
        config,
        challenge,
        serverUrlForDiscovery,
        fetchFn
      ),
      plugin: { config, ...(clientSecret !== undefined ? { clientSecret } : {}) },
    };
  }

  private createFlowProvider(flow: OAuthFlowBase): OAuthClientProvider {
    let resource: string | undefined;
    return {
      tokens: () => Promise.resolve(undefined),
      saveTokens: async (tokens) => {
        const scopes = grantScopeFields(tokens.scope, flow);
        await this.saveTokens({
          serverUrl: flow.serverUrlForStoreKey,
          tokens: { ...serverTokens(tokens), ...scopes },
          legacyBinding: deriveAuthorizationServerBinding(flow.discoveryState),
          flowGeneration: flow.signOutGeneration,
          clientId: flow.clientInformation?.client_id ?? flow.plugin?.config.clientId,
        });
      },
      saveDiscoveryState: (state) => {
        flow.discoveryState = state;
      },
      // The SDK compares this redirect-leg issuer with callback discovery before
      // sending the authorization code and PKCE verifier to the token endpoint.
      discoveryState: () => Promise.resolve(flow.discoveryState),
      redirectToAuthorization: (authorizationUrl) => {
        flow.authorizeUrl = authorizationUrl.toString();
        return Promise.resolve();
      },
      saveCodeVerifier: (codeVerifier) => {
        flow.codeVerifier = codeVerifier;
        return Promise.resolve();
      },
      codeVerifier: () => {
        if (!flow.codeVerifier) {
          return Promise.reject(new Error("Missing PKCE code verifier"));
        }
        return Promise.resolve(flow.codeVerifier);
      },
      invalidateCredentials: async (scope) => {
        // "discovery" (SDK v2) refers to cached AS metadata, which Xum does
        // not persist; nothing to invalidate.
        if (scope === "discovery") {
          return;
        }
        await this.invalidateStoredCredentials({
          serverUrl: flow.serverUrlForStoreKey,
          scope,
        });
      },
      // auth() reads this after clientInformation(), so it sends the chosen client's redirect.
      get redirectUrl() {
        return flow.redirectUri;
      },
      // auth() reads this before clientInformation(), so a registration (DCR) lists the
      // callback: only a document choice replaces flow.redirectUri.
      get clientMetadata() {
        return {
          redirect_uris: [flow.redirectUri],
          response_types: ["code"],
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: "none",
          // A registered client names itself as Xum's metadata document does. client_uri is
          // sent because Figma asks for a client's name and site before it lets a private MCP
          // app register clients, so a registration should carry both.
          client_name: XUM_MCP_OAUTH_CLIENT_METADATA.client_name,
          client_uri: XUM_MCP_OAUTH_CLIENT_METADATA.client_uri,
          scope: flow.scope,
        };
      },
      // auth() saves the resource before it reads the client, so the probe can send it.
      saveResourceUrl: (resourceUrl) => {
        resource = resourceUrl;
      },
      // The callback leg reuses the client the start chose, so only the start chooses.
      clientInformation: async () =>
        flow.clientInformation ?? (await this.chooseFlowClient(flow, resource)),
      ...(flow.plugin?.config.resource !== undefined
        ? { validateResourceURL: pluginResourceValidator(flow.plugin.config.resource) }
        : {}),
      saveClientInformation: async (clientInformation) => {
        // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
        const next = clientInformation as unknown as MCPOAuthClientInformation;
        // Memory keeps a plugin secret for the code exchange; the store does not.
        flow.clientInformation = next;

        await this.saveClientInformation({
          serverUrl: flow.serverUrlForStoreKey,
          clientInformation: persistedClientInfo(next, flow.plugin?.config),
          legacyBinding: deriveAuthorizationServerBinding(flow.discoveryState),
          flowGeneration: flow.signOutGeneration,
        });
      },
      state: () => Promise.resolve(flow.state),
    };
  }

  /**
   * The client a flow's start signs in with (see mcpOauthClientChoice): a plugin's client, a
   * client ID metadata document, or undefined, which makes auth() register one (DCR). A client
   * is registered per flow because the redirect URI varies (desktop loopback ports, proxied
   * server origins). A document also sets the flow's redirect URI and state, which auth() reads
   * next. auth() calls this after it saved the discovery state.
   */
  private async chooseFlowClient(
    flow: OAuthFlowBase,
    resource: string | undefined
  ): Promise<MCPOAuthClientInformation | undefined> {
    const plugin = pluginClient(flow.plugin?.config, flow.plugin?.clientSecret);
    const candidates = clientDocumentCandidates(flow.redirectUri);
    const choice = await chooseFlowClient(
      {
        hasPluginClient: plugin !== undefined,
        candidates,
        ...serverClientFacts(flow.discoveryState?.authorizationServerMetadata),
      },
      (candidate) => this.probeFlowClientDocument(flow, candidate, resource)
    );
    log.debug("[MCP OAuth] Chose the sign-in client", {
      flowId: flow.flowId,
      candidates: candidates.map((candidate) => candidate.kind),
      choice: typeof choice === "string" ? choice : choice.document.kind,
    });
    if (choice === "plugin") return plugin;
    if (choice === "dcr") return undefined;
    const document = choice.document;
    flow.redirectUri = document.redirectUri;
    if (document.kind === "relay") flow.state = relayState(flow.flowId, document.origin);
    return { client_id: document.url };
  }

  /**
   * Probes the flow's candidate document and watches whether this server serves it meanwhile
   * (serveClientMetadataDocument). Two sign-ins from one origin probe the same document, so
   * one can count the other's fetch as its own. That matters only when the server accepted
   * this probe without fetching: the sign-in then uses the document and can fail in the browser.
   */
  private async probeFlowClientDocument(
    flow: OAuthFlowBase,
    candidate: ClientDocumentCandidate,
    resource: string | undefined
  ): Promise<ClientDocumentProbe> {
    const discoveryState = flow.discoveryState;
    assert(discoveryState, "chooseFlowClient probes only a discovered server");
    const watcher = { url: candidate.url, served: false };
    this.documentServeWatchers.add(watcher);
    try {
      const outcome = await probeClientDocument({
        discoveryState,
        documentUrl: candidate.url,
        redirectUri: candidate.redirectUri,
        scope: flow.scope,
        resource,
        probeStatus: this.probeStatus,
        signal: flow.startAbort.signal,
      });
      return { outcome, documentServed: watcher.served };
    } finally {
      this.documentServeWatchers.delete(watcher);
    }
  }

  /** The stored tokens when they may serve this server (storedClientMatches). */
  private async readMatchingTokens(
    serverUrl: string,
    oauth: MCPServerOAuthConfig | undefined
  ): Promise<MCPOAuthTokens | undefined> {
    const creds = await this.getValidStoredCredentials({ serverUrl });
    return storedClientMatches(creds, oauth) ? creds?.tokens : undefined;
  }

  /** The stored client when it may serve a refresh for this server (storedClientUsable). */
  private async readUsableClient(
    serverUrl: string,
    oauth: MCPServerOAuthConfig | undefined
  ): Promise<MCPOAuthClientInformation | undefined> {
    const creds = await this.getValidStoredCredentials({ serverUrl });
    return storedClientUsable(creds, oauth) ? creds?.clientInformation : undefined;
  }

  /**
   * Names the stored bearer of a server. The credential broker keeps the reference in the store
   * when a renewal replaces the token behind it, so the number of renewals is part of the name.
   */
  private bearerOf(serverUrl: string, tokens: MCPOAuthTokens | undefined): string | undefined {
    return tokens && JSON.stringify([tokens.access_token, this.renewed.get(serverUrl) ?? 0]);
  }

  /**
   * Renews the stored grant of a server that refused a connection's bearer (401), then asks for
   * a sign-in when nothing is stored that the connection can present.
   *
   * Every workspace has its own connection to a server and all of them present the one stored
   * grant, so an expired access token is refused on all of them at once. Connections refused
   * with the same bearer share one refresh. A server that rotates refresh tokens
   * (mcp.notion.com) keeps only the newest one: of several refreshes sent at once Xum could
   * store an answer the server had already superseded, and the next expiry signed the user out.
   *
   * Known limit: a second Xum backend that shares the store (XUM_ALLOW_MULTIPLE_INSTANCES) can
   * still refresh the same grant at the same time; there is no cross-process lock.
   */
  private async renewGrant(input: GrantRenewal): Promise<void> {
    const key = JSON.stringify([input.serverUrl, input.refused]);
    let renewal = this.renewals.get(key);
    if (renewal === undefined) {
      renewal = this.renewGrantOnce(input).finally(() => this.renewals.delete(key));
      this.renewals.set(key, renewal);
    }
    await renewal;
    if ((await this.readMatchingTokens(input.serverUrl, input.oauth)) === undefined) {
      throw new Error("MCP OAuth login required");
    }
  }

  /**
   * Runs `fn`, which can replace stored secrets, while no renewal uses the old ones. It does not
   * wait for one that is under way, because a server can take long to answer.
   */
  async withoutRenewals<T>(fn: () => Promise<T>): Promise<T> {
    if (this.renewals.size > 0) {
      throw new Error("Xum is renewing an MCP sign-in. Try again in a moment");
    }
    const paused = fn();
    const settled = paused.then(
      () => undefined,
      () => undefined
    );
    this.renewalsPaused = settled;
    try {
      return await paused;
    } finally {
      if (this.renewalsPaused === settled) this.renewalsPaused = undefined;
    }
  }

  private async renewGrantOnce(input: GrantRenewal): Promise<void> {
    await this.renewalsPaused;
    const grant = await this.readMatchingTokens(input.serverUrl, input.oauth);
    // The refused bearer is no longer the stored one: a renewal that ended before this 401
    // arrived, a sign-in or a sign-out replaced it.
    if (grant === undefined || this.bearerOf(input.serverUrl, grant) !== input.refused) return;

    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(
      input.unauthorized.response
    );
    const result = await auth(
      this.createRenewalProvider({ serverUrl: input.serverUrl, oauth: input.oauth, grant }),
      {
        serverUrl: input.unauthorized.serverUrl,
        resourceMetadataUrl,
        scope,
        fetchFn: input.unauthorized.fetchFn,
      }
    );
    if (result === "AUTHORIZED") {
      // Not with each save of the tokens: the SDK also saves the old ones, to add their issuer.
      this.renewed.set(input.serverUrl, (this.renewed.get(input.serverUrl) ?? 0) + 1);
      return;
    }
    // The grant cannot be renewed: the server needs an interactive sign-in.
    await this.invalidateStoredCredentials({
      serverUrl: input.serverUrl,
      scope: "tokens",
      refreshedFrom: grant,
    });
  }

  /**
   * The SDK provider of one renewal. It reads, replaces and clears only `grant`, the stored
   * grant the renewal started from: a sign-in or sign-out that lands while the refresh is under
   * way keeps what it stored.
   */
  private createRenewalProvider(input: {
    serverUrl: string;
    oauth: MCPServerOAuthConfig | undefined;
    grant: MCPOAuthTokens;
  }): OAuthClientProvider {
    let discoveryState: OAuthDiscoveryState | undefined;
    let readClient: StoredClientIdentity | undefined;

    return {
      tokens: async () => {
        const tokens = await this.readMatchingTokens(input.serverUrl, input.oauth);
        return sameGrant(tokens, input.grant) ? tokens : undefined;
      },
      saveTokens: async (tokens) => {
        await this.saveTokens({
          serverUrl: input.serverUrl,
          tokens: serverTokens(tokens),
          legacyBinding: deriveAuthorizationServerBinding(discoveryState),
          refreshedFrom: input.grant,
        });
      },
      saveDiscoveryState: (state) => {
        // Cache only for downgrade-compatible writes; read-back would change SDK discovery behavior.
        discoveryState = state;
      },
      // A renewal never opens a browser: renewGrant asks for a sign-in instead.
      redirectToAuthorization: () => Promise.resolve(),
      saveCodeVerifier: () => Promise.resolve(),
      codeVerifier: () => Promise.reject(new Error("PKCE verifier is not available")),
      invalidateCredentials: async (scope) => {
        // "discovery" (SDK v2) refers to cached AS metadata, which Xum does
        // not persist; nothing to invalidate.
        if (scope === "discovery") {
          return;
        }
        await this.invalidateStoredCredentials({
          serverUrl: input.serverUrl,
          scope,
          refreshedFrom: input.grant,
        });
      },
      get redirectUrl() {
        // Never followed: a renewal does not redirect.
        return "http://127.0.0.1/";
      },
      get clientMetadata() {
        // Required by the interface; a renewal never signs in with it.
        return {
          redirect_uris: ["http://127.0.0.1/"],
        };
      },
      clientInformation: async () => {
        const stored = await this.readUsableClient(input.serverUrl, input.oauth);
        readClient = storedClientIdentity(stored);
        // Token refresh re-reads a plugin secret from its consented file.
        const plugin = stored && pluginClient(input.oauth, await readClientSecret(input.oauth));
        return stored && { ...stored, ...plugin };
      },
      discoveryState: () => Promise.resolve(pluginDiscoveryState(input.oauth)),
      ...(input.oauth?.resource !== undefined
        ? { validateResourceURL: pluginResourceValidator(input.oauth.resource) }
        : {}),
      saveClientInformation: async (clientInformation) => {
        await this.saveClientInformation({
          serverUrl: input.serverUrl,
          clientInformation: persistedClientInfo(
            // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
            clientInformation as unknown as MCPOAuthClientInformation,
            input.oauth
          ),
          legacyBinding: deriveAuthorizationServerBinding(discoveryState),
          expectedStoredClient: readClient,
        });
      },
    };
  }

  private async handleDesktopCallback(input: {
    flowId: string;
    code: string | null;
    iss: string | null;
    error: string | null;
    errorDescription?: string;
    res: http.ServerResponse;
  }): Promise<void> {
    const flow = this.desktopFlows.get(input.flowId);
    if (!flow || flow.settled) {
      input.res.statusCode = 409;
      input.res.setHeader("Content-Type", "text/html");
      input.res.end("<h1>OAuth flow already completed</h1>");
      return;
    }

    log.debug("[MCP OAuth] Callback received", { flowId: input.flowId });

    const result = await this.exchangeAuthorizationCode(flow, {
      code: input.code,
      iss: input.iss,
      error: input.error,
      errorDescription: input.errorDescription,
    });

    input.res.setHeader("Content-Type", "text/html");
    if (!result.success) {
      input.res.statusCode = 400;
    }

    input.res.end(
      renderOAuthCallbackHtml({
        title: result.success ? "Login complete" : "Login failed",
        message: result.success
          ? "You can return to Xum. You may now close this tab."
          : result.error,
        success: result.success,
      })
    );

    await this.finishDesktopFlow(input.flowId, result);
  }

  private async exchangeAuthorizationCode(
    flow: OAuthFlowBase,
    input: {
      code: string | null;
      iss?: string | null;
      error: string | null;
      errorDescription?: string;
    }
  ): Promise<Result<void, string>> {
    if (input.error) {
      // Callback error fields are attacker-controllable in a mix-up attack and
      // arrive before the SDK can check `iss`, so the SDK says not to display
      // them. Show only a standard RFC 6749 error code; keep the rest in logs.
      log.warn("[MCP OAuth] Authorization server returned an error", {
        error: input.error,
        errorDescription: input.errorDescription,
      });
      const code = RFC6749_AUTHORIZATION_ERROR_CODES.has(input.error)
        ? input.error
        : "unknown_error";
      return Err(`MCP OAuth error: ${code}`);
    }

    if (!input.code) {
      return Err("Missing OAuth code");
    }

    try {
      const provider = this.createFlowProvider(flow);

      const result = await auth(provider, {
        serverUrl: flow.serverUrlForDiscovery,
        authorizationCode: input.code,
        // The exchange can present a client secret that the credential broker holds.
        fetchFn: credentialFetch,
        // RFC 9207 mix-up defense: the SDK compares `iss` to the discovered
        // issuer and requires it when the issuer advertises support. Forward it
        // unmodified; null -> undefined because the SDK treats only undefined as absent.
        iss: input.iss ?? undefined,
        scope: flow.scope,
        resourceMetadataUrl: flow.resourceMetadataUrl,
      });

      if (result !== "AUTHORIZED") {
        return Err("OAuth exchange did not complete");
      }

      this.windowService?.focusMainWindow();

      return Ok(undefined);
    } catch (error) {
      // The received `iss` is attacker-controllable in a mix-up attack and the
      // SDK says callers must not display it; keep it in logs only (the SDK
      // JSON-encodes it in the message) and show just the trusted expected issuer.
      if (error instanceof IssuerMismatchError && error.kind === "authorization_response") {
        log.warn("[MCP OAuth] Authorization response issuer mismatch", { error: error.message });
        return Err(
          `Issuer mismatch in authorization response (RFC 9207): the response did not come from the expected authorization server ${JSON.stringify(error.expected)}`
        );
      }
      const message = getErrorMessage(error);
      return Err(message);
    }
  }

  /** mcp_oauth_flow_completed or _failed, for a flow that sent its start event. */
  private captureFlowEndTelemetry(flow: OAuthFlowBase, result: Result<void, string>): void {
    if (!flow.startReported) return;
    const properties = {
      transport: flow.transport,
      duration_ms_b2: roundToBase2(Math.max(0, Date.now() - flow.startedAtMs)),
      has_scope_hint: Boolean(flow.scope),
      has_resource_metadata_hint: Boolean(flow.resourceMetadataUrl),
    };
    if (result.success) {
      this.captureTelemetry({ event: "mcp_oauth_flow_completed", properties });
      return;
    }
    this.captureTelemetry({
      event: "mcp_oauth_flow_failed",
      properties: { ...properties, error_category: this.getOAuthFlowErrorCategory(result.error) },
    });
  }

  private async finishDesktopFlow(flowId: string, result: Result<void, string>): Promise<void> {
    const flow = this.desktopFlows.get(flowId);
    if (!flow || flow.settled) return;

    flow.settled = true;
    clearTimeout(flow.timeout);
    flow.startAbort.abort();

    this.captureFlowEndTelemetry(flow, result);

    try {
      flow.resolveResult(result);

      await closeServer(flow.server);
    } catch (error) {
      log.debug("[MCP OAuth] Failed to close OAuth callback listener", { error });
    } finally {
      if (flow.cleanupTimeout !== null) {
        clearTimeout(flow.cleanupTimeout);
      }
      flow.cleanupTimeout = setTimeout(() => {
        this.desktopFlows.delete(flowId);
      }, COMPLETED_FLOW_TTL_MS);
    }
  }

  private finishServerFlow(flowId: string, result: Result<void, string>): Promise<void> {
    const flow = this.serverFlows.get(flowId);
    if (!flow || flow.settled) {
      return Promise.resolve();
    }

    flow.settled = true;
    clearTimeout(flow.timeout);
    flow.startAbort.abort();

    this.captureFlowEndTelemetry(flow, result);

    try {
      flow.resolveResult(result);
    } finally {
      if (flow.cleanupTimeout !== null) {
        clearTimeout(flow.cleanupTimeout);
      }
      flow.cleanupTimeout = setTimeout(() => {
        this.serverFlows.delete(flowId);
      }, COMPLETED_FLOW_TTL_MS);
    }

    return Promise.resolve();
  }

  private async getValidStoredCredentials(input: {
    serverUrl: string;
  }): Promise<MCPOAuthStoredCredentials | null> {
    await this.ensureStoreLoaded();
    const store = this.store;
    if (!store) {
      return null;
    }

    const creds = store.entries[input.serverUrl];
    if (!creds) {
      return null;
    }

    // Defensive: Never use credentials bound to a different (normalized) URL.
    //
    // This shouldn't happen in a well-formed v2 store, but it can happen if the
    // store file is manually edited or corrupted.
    const storedUrlKey = normalizeServerUrlForComparison(creds.serverUrl);
    if (!storedUrlKey || storedUrlKey !== input.serverUrl) {
      await this.logout({ serverUrl: input.serverUrl });
      return null;
    }

    return creds;
  }

  private async invalidateStoredCredentials(input: {
    serverUrl: string;
    scope: "all" | "client" | "tokens" | "verifier";
    /**
     * A renewal: the stored grant it refreshes. Nothing is cleared once another write replaced
     * that grant: the client and tokens stored now belong to a newer sign-in.
     */
    refreshedFrom?: MCPOAuthTokens;
  }): Promise<void> {
    await this.storeLock.withLock(this.storeFilePath, async () => {
      const store = await this.ensureStoreLoadedLocked();
      const creds = store.entries[input.serverUrl];
      if (!creds) {
        return;
      }
      if (input.refreshedFrom !== undefined && !sameGrant(creds.tokens, input.refreshedFrom)) {
        return;
      }

      if (input.scope === "tokens" || input.scope === "all") {
        creds.tokens = undefined;
      }

      if (input.scope === "client" || input.scope === "all") {
        creds.clientInformation = undefined;
      }

      // verifier is per-flow (in-memory) only.

      creds.updatedAtMs = Date.now();

      // If everything is gone, prune the entry.
      if (!creds.tokens && !creds.clientInformation) {
        delete store.entries[input.serverUrl];
      }

      await this.persistStoreLocked(store);
    });
  }

  private async saveTokens(input: {
    serverUrl: string;
    tokens: MCPOAuthTokens;
    legacyBinding?: AuthorizationServerBinding;
    /** An interactive flow's sign-out generation; the save is dropped when it is stale. */
    flowGeneration?: number;
    /**
     * The client a sign-in's tokens were issued to. A renewal passes none: storing another
     * client clears the grant it is pinned to (saveClientInformation).
     */
    clientId?: string;
    /**
     * A background refresh: the stored grant it started from. The save is dropped once another
     * write replaced that grant; a response without scope keeps its scope (RFC 6749 §6).
     */
    refreshedFrom?: MCPOAuthTokens;
  }): Promise<void> {
    const saved = await this.storeLock.withLock(this.storeFilePath, async () => {
      if (this.isStaleFlowSave(input.serverUrl, input.flowGeneration)) return false;
      const store = await this.ensureStoreLoadedLocked();
      const conflict = tokenWriteConflict(store.entries[input.serverUrl], input);
      if (conflict !== undefined) {
        log.info(`[MCP OAuth] Dropping tokens ${conflict}`, { serverUrl: input.serverUrl });
        return false;
      }
      const creds = (store.entries[input.serverUrl] ??= {
        serverUrl: input.serverUrl,
        updatedAtMs: Date.now(),
      });
      const serverMatches = normalizeServerUrlForComparison(creds.serverUrl) === input.serverUrl;
      // Do not carry a legacy binding across defensive server URL replacement.
      const legacyBinding =
        input.legacyBinding ??
        (serverMatches && creds.tokens ? parseAuthorizationServerBinding(creds.tokens) : undefined);

      // Defensive: Never keep tokens bound to a different URL.
      if (!serverMatches) {
        creds.clientInformation = undefined;
      }

      creds.serverUrl = input.serverUrl;
      creds.tokens = { ...input.tokens, ...refreshedScope(input), ...legacyBinding };
      creds.updatedAtMs = Date.now();

      await this.persistStoreLocked(store);
      return true;
    });
    rejectDroppedFlowSave(saved, input.flowGeneration);
    this.endInsufficientScopePrompt(saved, input);
    if (saved) this.onCredentialsSaved();
  }

  /** A stale flow's write, or a refresh's back-stamp of a client another sign-in replaced. */
  private dropsClientWrite(
    store: McpOauthStoreFile,
    input: {
      serverUrl: string;
      flowGeneration?: number;
      expectedStoredClient?: StoredClientIdentity;
    }
  ): boolean {
    if (this.isStaleFlowSave(input.serverUrl, input.flowGeneration)) return true;
    const stored = store.entries[input.serverUrl]?.clientInformation;
    if (!storedClientReplaced(stored, input.expectedStoredClient)) return false;
    log.info("[MCP OAuth] Dropping a refresh's client write: another sign-in replaced it", {
      serverUrl: input.serverUrl,
    });
    return true;
  }

  private async saveClientInformation(input: {
    serverUrl: string;
    clientInformation: MCPOAuthClientInformation;
    legacyBinding?: AuthorizationServerBinding;
    flowGeneration?: number;
    /** A background refresh's read client: the write is dropped once another replaced it. */
    expectedStoredClient?: StoredClientIdentity;
  }): Promise<void> {
    const saved = await this.storeLock.withLock(this.storeFilePath, async () => {
      const store = await this.ensureStoreLoadedLocked();
      if (this.dropsClientWrite(store, input)) return false;
      const creds = (store.entries[input.serverUrl] ??= {
        serverUrl: input.serverUrl,
        updatedAtMs: Date.now(),
      });
      const serverMatches = normalizeServerUrlForComparison(creds.serverUrl) === input.serverUrl;
      // Do not carry a legacy binding across defensive server URL replacement.
      const legacyBinding =
        input.legacyBinding ??
        (serverMatches && creds.clientInformation
          ? parseAuthorizationServerBinding(creds.clientInformation)
          : undefined);

      // Defensive: Never keep client info bound to a different URL.
      if (!serverMatches) {
        creds.tokens = undefined;
      }

      // Defensive: Refresh tokens are bound to a specific OAuth client_id.
      if (
        creds.clientInformation?.client_id &&
        creds.clientInformation.client_id !== input.clientInformation.client_id
      ) {
        creds.tokens = undefined;
      }

      creds.serverUrl = input.serverUrl;
      creds.clientInformation = { ...input.clientInformation, ...legacyBinding };
      creds.updatedAtMs = Date.now();

      await this.persistStoreLocked(store);
      return true;
    });
    rejectDroppedFlowSave(saved, input.flowGeneration);
  }

  /**
   * The identity of the store file the cache was read from (or last written). Another Xum
   * backend can share mcp-oauth.json (XUM_ALLOW_MULTIPLE_INSTANCES) and sign a server out or in
   * there: every use and every write first compares the file's identity and rereads it when it
   * changed (#6123); after its own write it rereads once. Known limit: there is no
   * cross-process lock, so two writes that interleave can still lose one update.
   */
  private storeStamp: string | null = null;

  /** Inode, size and times of the store file ("missing" without one). */
  private async readStoreStamp(): Promise<string | null> {
    try {
      const stat = await fsPromises.stat(this.storeFilePath, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return "missing";
      // Keep the cache on another stat error: a reread that fails resets the store on disk.
      log.debug("[MCP OAuth] Could not stat the store file", { error });
      return this.storeStamp;
    }
  }

  private async cacheIsCurrent(): Promise<boolean> {
    return this.store !== null && (await this.readStoreStamp()) === this.storeStamp;
  }

  private async ensureStoreLoaded(): Promise<void> {
    if (await this.cacheIsCurrent()) {
      return;
    }

    await this.storeLock.withLock(this.storeFilePath, async () => {
      await this.ensureStoreLoadedLocked();
    });
  }

  private async ensureStoreLoadedLocked(): Promise<McpOauthStoreFile> {
    // Stat before the read: a write in between only causes one more reread.
    const stamp = await this.readStoreStamp();
    if (this.store && stamp === this.storeStamp) {
      return this.store;
    }
    // Credential reads outside the lock (getValidStoredCredentials) use the cached store once
    // its stamp matches the file. The old store and stamp stay until the new store is read: a
    // store cleared during the read made such a read find no credentials, and its connection
    // asked for a sign-in.
    const cache = (store: McpOauthStoreFile): McpOauthStoreFile => {
      this.store = store;
      this.storeStamp = stamp;
      return store;
    };

    try {
      const raw = await fsPromises.readFile(this.storeFilePath, "utf-8");
      const parsed = parseStoreFile(raw);
      if (!parsed) {
        log.warn("[MCP OAuth] Invalid store file; resetting", { filePath: this.storeFilePath });
        const reset = cache(createEmptyStore());
        await this.persistStoreBestEffortLocked(reset);
        return reset;
      }

      if (parsed.version === 1) {
        const migrated = cache(migrateStoreV1ToV2(parsed));
        await this.persistStoreBestEffortLocked(migrated);
        return migrated;
      }

      return cache(parsed);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return cache(createEmptyStore());
      }

      log.warn("[MCP OAuth] Failed to read store file; resetting", { error });
      const reset = cache(createEmptyStore());
      await this.persistStoreBestEffortLocked(reset);
      return reset;
    }
  }

  /**
   * Moves the secrets of the store into the credential broker. A sign-in moves as a whole, and one
   * that is being renewed waits for the next save: the renewal looks for the grant it started from.
   */
  async sealCredentials(
    broker: CredentialBroker
  ): Promise<{ sealed: number; kept: Array<{ serverUrl: string; reason: string }> }> {
    const kept: Array<{ serverUrl: string; reason: string }> = [];
    const ids: string[] = [];
    const renewing = (serverUrl: string) =>
      [...this.renewals.keys()].some((key) => (JSON.parse(key) as unknown[])[0] === serverUrl);
    await this.storeLock.withLock(this.storeFilePath, async () => {
      const store = await this.ensureStoreLoadedLocked();
      for (const [serverUrl, credentials] of Object.entries(store.entries)) {
        if (!hasPlainMcpSecret(credentials) || renewing(serverUrl)) continue;
        try {
          const sealed = await sealMcpCredentials(credentials, broker);
          if (renewing(serverUrl)) {
            await Promise.allSettled(sealed.ids.map((id) => broker.remove(id)));
            continue;
          }
          store.entries[serverUrl] = sealed.credentials;
          ids.push(...sealed.ids);
        } catch (error) {
          kept.push({ serverUrl, reason: getErrorMessage(error) });
        }
      }
      if (ids.length === 0) return;
      try {
        await this.persistStoreLocked(store);
      } catch (error) {
        await Promise.allSettled(ids.splice(0).map((id) => broker.remove(id)));
        throw error;
      }
    });
    return { sealed: ids.length, kept };
  }

  /** Replaces each secret of the store by `map` of it, and saves the store if one changed. */
  async mapSecrets(map: (value: string) => string): Promise<void> {
    await this.storeLock.withLock(this.storeFilePath, async () => {
      const store = await this.ensureStoreLoadedLocked();
      let changed = false;
      const apply = (value: string) => {
        const next = map(value);
        changed ||= next !== value;
        return next;
      };
      for (const { tokens, clientInformation: client } of Object.values(store.entries)) {
        if (tokens) tokens.access_token = apply(tokens.access_token);
        if (tokens?.refresh_token) tokens.refresh_token = apply(tokens.refresh_token);
        if (client?.client_secret) client.client_secret = apply(client.client_secret);
      }
      if (changed) await this.persistStoreLocked(store);
    });
  }

  private async persistStoreBestEffortLocked(store: McpOauthStoreFile): Promise<void> {
    try {
      await this.persistStoreLocked(store);
    } catch (error) {
      // Store read/repair must never crash the app at startup. Keep the in-memory state: the
      // failed write dropped the cache, and the file still holds what the repair replaces.
      this.store = store;
      log.warn("[MCP OAuth] Failed to persist store file; continuing with in-memory state", {
        error,
      });
    }
  }

  private async persistStoreLocked(store: McpOauthStoreFile): Promise<void> {
    // Ensure ~/.xum exists.
    await fsPromises.mkdir(this.config.rootDir, { recursive: true });

    await writeFileAtomic(this.storeFilePath, JSON.stringify(store, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    }).catch((error: unknown) => {
      // The caller already changed the cached store: drop it, so the next read reloads the
      // file. Otherwise a failed sign-out reads as done and a retry would not write it (#6122).
      this.store = null;
      throw error;
    });
    // Another process can replace the file right after this write, so a stat here can name
    // its file: reread on the next use instead (the cache is this process's own content).
    this.storeStamp = null;
  }
}
