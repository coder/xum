/**
 * Xum's OAuth Client ID Metadata Documents (CIMD) for MCP sign-in (#8183).
 *
 * An authorization server that advertises `client_id_metadata_document_supported` accepts
 * a document's URL as `client_id` and fetches the document instead of asking Xum to
 * register a client (DCR). Some servers support only CIMD. The docs site serves the documents
 * in XUM_HOSTED_CLIENT_METADATA_DOCUMENTS under docs/oauth/, each equal to its constant here.
 * A remote Xum server serves its own document (clientDocumentCandidates).
 *
 * The URL is the docs site's final host: mux.coder.com and xum.coder.com redirect to it,
 * and an authorization server refuses a document behind a redirect.
 */
export const XUM_MCP_OAUTH_CLIENT_ID = "https://xum.cdr.dev/oauth/client-metadata.json";

/**
 * Xum's OAuth redirect relay page (docs/oauth/relay.mdx, #8220), the only redirect URI of the
 * relay client's document. It sends the browser on to the remote Xum server that its state
 * names (relayState), once the user confirms that server's origin.
 */
export const XUM_MCP_OAUTH_RELAY_URL = "https://xum.cdr.dev/oauth/relay";

/** The client ID of a sign-in through the relay page (XUM_MCP_OAUTH_RELAY_CLIENT_METADATA). */
export const XUM_MCP_OAUTH_RELAY_CLIENT_ID = "https://xum.cdr.dev/oauth/relay-client-metadata.json";

/** The server-mode sign-in's callback route on a Xum server (src/node/orpc/server.ts). */
export const MCP_OAUTH_SERVER_CALLBACK_PATH = "/auth/mcp-oauth/callback";

/** Where a Xum server serves the document for its own origin (src/node/orpc/server.ts). */
export const SELF_HOSTED_CLIENT_METADATA_PATH = "/oauth/client-metadata.json";

/** A client ID metadata document: `clientId` is the URL that serves it. */
export function clientMetadataDocument(
  clientId: string,
  clientName: string,
  redirectUris: readonly string[]
) {
  return {
    client_id: clientId,
    client_name: clientName,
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
  "Xum",
  // The desktop loopback listener's /callback, and the server-mode callback route on a
  // local (loopback) origin. A loopback redirect may use any port (redirectUriMatches).
  // Loopback only: a code for this client lands on the machine that asked for it, so a consent
  // given to this client is no use to anyone else (see XUM_MCP_OAUTH_RELAY_CLIENT_METADATA).
  [
    "http://127.0.0.1/callback",
    "http://127.0.0.1/auth/mcp-oauth/callback",
    "http://localhost/auth/mcp-oauth/callback",
  ]
);

/**
 * The client of a sign-in through the relay page, apart from the desktop client: anyone can
 * start a sign-in whose state names their own origin, and the relay then sends the code there
 * once the user continues. A separate client ID keeps the consent a user gave the desktop
 * client (which an authorization server may not ask for again) from covering such a sign-in,
 * and its name tells the two apart on a consent page.
 */
export const XUM_MCP_OAUTH_RELAY_CLIENT_METADATA: ClientMetadataDocument = clientMetadataDocument(
  XUM_MCP_OAUTH_RELAY_CLIENT_ID,
  "Xum (remote server)",
  [XUM_MCP_OAUTH_RELAY_URL]
);

/** The documents the docs site serves, each at its client ID (docs/<client ID path>). */
export const XUM_HOSTED_CLIENT_METADATA_DOCUMENTS: readonly ClientMetadataDocument[] = [
  XUM_MCP_OAUTH_CLIENT_METADATA,
  XUM_MCP_OAUTH_RELAY_CLIENT_METADATA,
];

/**
 * The state of a sign-in through the relay page: the flow ID, a ".", and the Xum server's origin
 * in base64url. The relay page reads the origin back (relayTarget in docs/snippets/oauth-relay.jsx).
 * Flow IDs never contain "." (crypto.randomUUID, or CALLER_FLOW_ID_PATTERN in mcpOauthService.ts).
 * The origin is ASCII: a URL origin serializes a hostname in punycode.
 */
export function relayState(flowId: string, origin: string): string {
  const encoded = btoa(origin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${flowId}.${encoded}`;
}

/** The flow ID a callback's state names: the part before a relay state's ".", else all of it. */
export function flowIdOfState(state: string): string {
  return state.split(".", 1)[0];
}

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

/**
 * A document a sign-in can offer as its client_id, before the server has accepted it, and the
 * redirect URI that the sign-in then sends.
 */
export type ClientDocumentCandidate =
  | { kind: "shared"; url: string; redirectUri: string }
  | { kind: "self-hosted"; url: string; redirectUri: string; origin: string }
  // `origin` is the Xum server's, which the relay state names (relayState).
  | { kind: "relay"; url: string; redirectUri: string; origin: string };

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
 * The client ID metadata documents a sign-in whose callback is `callbackUri` can offer, the
 * preferred first (chooseFlowClient tries them in this order). Xum's shared document, when it
 * lists the callback (the desktop loopback flow, local server mode). On a remote https origin,
 * the document the Xum server there serves, and then the relay client's through the relay page,
 * which works when no authorization server can reach that Xum server (behind a login, or on a
 * private network). Any other callback (http on a remote host) has none and registers a client.
 */
export function clientDocumentCandidates(callbackUri: string): ClientDocumentCandidate[] {
  if (clientMetadataDocumentAllows(callbackUri)) {
    return [{ kind: "shared", url: XUM_MCP_OAUTH_CLIENT_ID, redirectUri: callbackUri }];
  }
  const origin = selfHostedOrigin(callbackUri);
  if (origin === undefined) return [];
  return [
    {
      kind: "self-hosted",
      url: `${origin}${SELF_HOSTED_CLIENT_METADATA_PATH}`,
      redirectUri: callbackUri,
      origin,
    },
    {
      kind: "relay",
      url: XUM_MCP_OAUTH_RELAY_CLIENT_ID,
      redirectUri: XUM_MCP_OAUTH_RELAY_URL,
      origin,
    },
  ];
}

/**
 * The document a Xum server serves for its public `origin` (a URL origin), or undefined when
 * a sign-in from that origin has no self-hosted candidate. Its client_id and redirect URI are
 * the strings a sign-in from that origin sends, byte for byte.
 */
export function selfHostedClientMetadataDocument(
  origin: string
): ClientMetadataDocument | undefined {
  const candidate = clientDocumentCandidates(`${origin}${MCP_OAUTH_SERVER_CALLBACK_PATH}`).find(
    (offered) => offered.kind === "self-hosted"
  );
  return candidate && clientMetadataDocument(candidate.url, "Xum", [candidate.redirectUri]);
}
