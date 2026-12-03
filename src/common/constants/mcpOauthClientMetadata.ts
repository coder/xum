/**
 * Xum's OAuth Client ID Metadata Document (CIMD) for MCP sign-in (#8183).
 *
 * An authorization server that advertises `client_id_metadata_document_supported` accepts
 * this document's URL as `client_id` and fetches the document instead of asking Xum to
 * register a client (DCR). Some servers support only CIMD. The docs site serves the copy
 * at docs/oauth/client-metadata.json, which must equal XUM_MCP_OAUTH_CLIENT_METADATA.
 *
 * The URL is the docs site's final host: mux.coder.com and xum.coder.com redirect to it,
 * and an authorization server refuses a document behind a redirect.
 */
export const XUM_MCP_OAUTH_CLIENT_ID = "https://xum.cdr.dev/oauth/client-metadata.json";

export const XUM_MCP_OAUTH_CLIENT_METADATA = {
  client_id: XUM_MCP_OAUTH_CLIENT_ID,
  client_name: "Xum",
  client_uri: new URL(XUM_MCP_OAUTH_CLIENT_ID).origin,
  // The desktop loopback listener's /callback, and the server-mode callback route on a
  // local (loopback) origin. A loopback redirect may use any port (redirectUriMatches).
  redirect_uris: [
    "http://127.0.0.1/callback",
    "http://127.0.0.1/auth/mcp-oauth/callback",
    "http://localhost/auth/mcp-oauth/callback",
  ],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  // A public client: CIMD forbids shared-secret authentication (draft-03 §4.1).
  token_endpoint_auth_method: "none",
} as const;

const LOOPBACK_ORIGINS = ["http://127.0.0.1", "http://[::1]", "http://localhost"];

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

/** Whether a sign-in with this redirect URI can use Xum's client ID metadata document. */
export function clientMetadataDocumentAllows(redirectUri: string): boolean {
  return XUM_MCP_OAUTH_CLIENT_METADATA.redirect_uris.some((registered) =>
    redirectUriMatches(registered, redirectUri)
  );
}
