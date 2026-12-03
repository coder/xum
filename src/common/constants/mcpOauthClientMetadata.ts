/**
 * Xum's OAuth Client ID Metadata Documents (CIMD) for MCP sign-in (#8183).
 *
 * An authorization server that advertises `client_id_metadata_document_supported` accepts
 * a document's URL as `client_id` and fetches the document instead of asking Xum to
 * register a client (DCR). Some servers support only CIMD. The docs site serves the shared
 * copy at docs/oauth/client-metadata.json, which must equal XUM_MCP_OAUTH_CLIENT_METADATA.
 * A remote Xum server serves its own document (clientDocumentCandidate).
 *
 * The URL is the docs site's final host: mux.coder.com and xum.coder.com redirect to it,
 * and an authorization server refuses a document behind a redirect.
 */
export const XUM_MCP_OAUTH_CLIENT_ID = "https://xum.cdr.dev/oauth/client-metadata.json";

/** The server-mode sign-in's callback route on a Xum server (src/node/orpc/server.ts). */
export const MCP_OAUTH_SERVER_CALLBACK_PATH = "/auth/mcp-oauth/callback";

/** Where a Xum server serves the document for its own origin (src/node/orpc/server.ts). */
export const SELF_HOSTED_CLIENT_METADATA_PATH = "/oauth/client-metadata.json";

/** A client ID metadata document: `clientId` is the URL that serves it. */
export function clientMetadataDocument(clientId: string, redirectUris: readonly string[]) {
  return {
    client_id: clientId,
    client_name: "Xum",
    client_uri: new URL(clientId).origin,
    redirect_uris: [...redirectUris],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    // A public client: CIMD forbids shared-secret authentication (draft-03 §4.1).
    token_endpoint_auth_method: "none",
  };
}

export type ClientMetadataDocument = ReturnType<typeof clientMetadataDocument>;

export const XUM_MCP_OAUTH_CLIENT_METADATA: ClientMetadataDocument = clientMetadataDocument(
  XUM_MCP_OAUTH_CLIENT_ID,
  // The desktop loopback listener's /callback, and the server-mode callback route on a
  // local (loopback) origin. A loopback redirect may use any port (redirectUriMatches).
  [
    "http://127.0.0.1/callback",
    "http://127.0.0.1/auth/mcp-oauth/callback",
    "http://localhost/auth/mcp-oauth/callback",
  ]
);

const LOOPBACK_HOSTNAMES = ["127.0.0.1", "[::1]", "localhost"];
const LOOPBACK_ORIGINS = LOOPBACK_HOSTNAMES.map((hostname) => `http://${hostname}`);

/**
 * Whether an authorization server accepts `requested` for the `registered` redirect URI:
 * the same string, or, for an http loopback URI, the same string with a port added
 * (RFC 8252 §7.3, CIMD draft-03 §4.2). Compares strings: a URI that only parses equal fails.
 */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (requested === registered) return true;
  const origin = LOOPBACK_ORIGINS.find((candidate) => registered.startsWith(`${candidate}/`));
  if (origin === undefined) return false;
  const path = registered.slice(origin.length);
  if (!requested.startsWith(`${origin}:`) || !requested.endsWith(path)) return false;
  return /^\d+$/.test(requested.slice(origin.length + 1, requested.length - path.length));
}

/** Whether a sign-in with this redirect URI can use Xum's shared client ID metadata document. */
export function clientMetadataDocumentAllows(redirectUri: string): boolean {
  return XUM_MCP_OAUTH_CLIENT_METADATA.redirect_uris.some((registered) =>
    redirectUriMatches(registered, redirectUri)
  );
}

/** The document a sign-in can offer as its client_id, before the server has accepted it. */
export type ClientDocumentCandidate =
  | { kind: "shared"; url: string }
  | { kind: "self-hosted"; url: string; origin: string };

/**
 * The origin of a server-mode callback on a remote https origin: the Xum server there can
 * serve a document whose redirect_uris lists that callback, on the callback's own origin
 * (CIMD draft-03 §10.2 lets a server require that). A loopback host is not reachable from
 * an authorization server, and the shared document covers http loopback origins.
 */
function selfHostedOrigin(redirectUri: string): string | undefined {
  if (!URL.canParse(redirectUri)) return undefined;
  const url = new URL(redirectUri);
  if (url.protocol !== "https:" || LOOPBACK_HOSTNAMES.includes(url.hostname)) return undefined;
  // The exact string the document lists: no query, no fragment, no unnormalized form.
  return redirectUri === `${url.origin}${MCP_OAUTH_SERVER_CALLBACK_PATH}` ? url.origin : undefined;
}

/**
 * The client ID metadata document a sign-in with this redirect URI can use: Xum's shared
 * document when it lists the redirect (the desktop loopback flow, local server mode), else
 * the document a remote Xum server serves for its https origin. Any other redirect (http on
 * a remote host) has none and registers a client (DCR).
 */
export function clientDocumentCandidate(redirectUri: string): ClientDocumentCandidate | undefined {
  if (clientMetadataDocumentAllows(redirectUri)) {
    return { kind: "shared", url: XUM_MCP_OAUTH_CLIENT_ID };
  }
  const origin = selfHostedOrigin(redirectUri);
  if (origin === undefined) return undefined;
  return { kind: "self-hosted", url: `${origin}${SELF_HOSTED_CLIENT_METADATA_PATH}`, origin };
}

/**
 * The document a Xum server serves for its public `origin` (a URL origin), or undefined when
 * a sign-in from that origin has no self-hosted candidate. Its client_id and redirect URI are
 * the strings a sign-in from that origin sends, byte for byte.
 */
export function selfHostedClientMetadataDocument(
  origin: string
): ClientMetadataDocument | undefined {
  const redirectUri = `${origin}${MCP_OAUTH_SERVER_CALLBACK_PATH}`;
  const candidate = clientDocumentCandidate(redirectUri);
  return candidate?.kind === "self-hosted"
    ? clientMetadataDocument(candidate.url, [redirectUri])
    : undefined;
}
