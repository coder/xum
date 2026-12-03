import * as crypto from "crypto";
import { startAuthorization, type OAuthDiscoveryState } from "@modelcontextprotocol/client";
import type { ClientDocumentCandidate } from "@/common/constants/mcpOauthClientMetadata";
import { log } from "@/node/services/log";
import type { PinnedHttpsStatusProbe } from "@/node/utils/network/pinnedHttpsFetch";

/*
 * Which client an interactive MCP OAuth sign-in uses (#8183).
 *
 * The MCP spec (2025-11-25) prefers a pre-registered client, then a client ID metadata
 * document, then DCR. A server that offers both a document and DCR can still refuse the
 * document: it is not hosted, the server allows only some document hosts, or it cannot reach
 * it. The server then refuses on its own page in the browser (RFC 6749 §4.1.2.1 forbids
 * redirecting to the client), so Xum never hears of it, while DCR would have worked. So before
 * the browser opens, Xum sends the same authorization request itself (probeClientDocument) and
 * uses the document only when the server accepts it.
 */

export type ProbeOutcome = "accepted" | "refused";

export interface ClientDocumentProbe {
  outcome: ProbeOutcome;
  /** Whether this Xum server served the candidate document while the probe ran. */
  documentServed: boolean;
}

export type FlowClientChoice = "plugin" | "document" | "dcr";

export interface FlowClientFacts {
  hasPluginClient: boolean;
  /** The server advertises client_id_metadata_document_supported. */
  serverAcceptsDocuments: boolean;
  /** The server advertises a registration_endpoint (DCR). */
  serverRegistersClients: boolean;
  candidate: ClientDocumentCandidate["kind"] | undefined;
  /** The probe's result, once chooseFlowClient asked for it. */
  probe?: ClientDocumentProbe;
}

/** Whether a probe shows that the server accepts the candidate document. */
const PROBE_PROVES_DOCUMENT: Record<
  ClientDocumentCandidate["kind"],
  (probe: ClientDocumentProbe) => boolean
> = {
  shared: (probe) => probe.outcome === "accepted",
  // An accepted request alone proves little here: a server can answer before it reads the
  // client (a login page first). Xum serves this document itself, so it also requires that the
  // server fetched it during the probe. A server that cached the document fetches nothing, so
  // a repeat sign-in within its cache lifetime (coder/faucet: 5 minutes) registers a client
  // instead, which still works.
  "self-hosted": (probe) => probe.outcome === "accepted" && probe.documentServed,
};

/**
 * The client a sign-in uses: a table whose rows are read top down. "probe" asks the caller to
 * run probeClientDocument and call again with `probe` set, which never answers "probe". The
 * shared row trusts an accepted probe: a server that answers 200-399 before it reads the
 * client is not told apart, and the sign-in then fails in the browser as before the probe.
 */
export function chooseFlowClient(
  facts: FlowClientFacts & { probe: ClientDocumentProbe }
): FlowClientChoice;
export function chooseFlowClient(facts: FlowClientFacts): FlowClientChoice | "probe";
export function chooseFlowClient(facts: FlowClientFacts): FlowClientChoice | "probe" {
  if (facts.hasPluginClient) return "plugin";
  if (!facts.serverAcceptsDocuments || facts.candidate === undefined) return "dcr";
  // No registration to fall back to, so a probe could only lose.
  if (!facts.serverRegistersClients) return "document";
  if (facts.probe === undefined) return "probe";
  return PROBE_PROVES_DOCUMENT[facts.candidate](facts.probe) ? "document" : "dcr";
}

type AuthorizationServerMetadata = NonNullable<OAuthDiscoveryState["authorizationServerMetadata"]>;

/** The facts chooseFlowClient reads from the server's metadata, as the SDK's auth() reads them. */
export function serverClientFacts(
  metadata: AuthorizationServerMetadata | undefined
): Pick<FlowClientFacts, "serverAcceptsDocuments" | "serverRegistersClients"> {
  return {
    serverAcceptsDocuments: metadata?.client_id_metadata_document_supported === true,
    serverRegistersClients: metadata?.registration_endpoint !== undefined,
  };
}

function scopesOf(metadata: { scopes_supported?: string[] } | undefined): string[] {
  return metadata?.scopes_supported ?? [];
}

/**
 * The scope auth() puts in the authorization request. A copy of determineScope from
 * @modelcontextprotocol/client 2.3.1, which the SDK does not export, for the interactive flow
 * provider: its clientMetadata.scope is the requested scope, and it asks for refresh tokens.
 */
function authorizationScope(requested: string | undefined, state: OAuthDiscoveryState): string {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- the SDK's ||: an empty requested scope falls through too
  const scope = requested || scopesOf(state.resourceMetadata).join(" ");
  const addOfflineAccess =
    scope !== "" &&
    scopesOf(state.authorizationServerMetadata).includes("offline_access") &&
    !scope.split(" ").includes("offline_access");
  return addOfflineAccess ? `${scope} offline_access` : scope;
}

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Sends the authorization request that the sign-in is about to open in the browser, with the
 * candidate document as client_id, and reports whether the server accepted it. 200-399 (a
 * consent or login page, or a redirect) accepts. Any other status refuses, and so does null
 * (probeStatus refused the target, or a network error, the timeout or `signal` ended it): the
 * sign-in then registers a client (DCR). The probe never follows a redirect and sends no
 * cookies, and its state and PKCE pair are thrown away: the browser's request gets its own.
 *
 * The authorization endpoint comes from untrusted discovery metadata and this request runs on
 * the Xum backend, so production passes pinnedHttpsStatusProbe, which reaches only public https
 * targets: no blind SSRF into loopback, private or metadata addresses. The MCP spec (2025-11-25,
 * Communication Security) already requires https for every authorization server endpoint, so
 * only an http or private-network authorization server loses the probe, and it gets DCR.
 */
export async function probeClientDocument(input: {
  discoveryState: OAuthDiscoveryState;
  documentUrl: string;
  redirectUri: string;
  scope: string | undefined;
  resource: string | undefined;
  probeStatus: PinnedHttpsStatusProbe;
  /** Ends the probe early, for example when the sign-in's start is cancelled. */
  signal: AbortSignal;
}): Promise<ProbeOutcome> {
  const { authorizationUrl } = await startAuthorization(
    input.discoveryState.authorizationServerUrl,
    {
      metadata: input.discoveryState.authorizationServerMetadata,
      clientInformation: { client_id: input.documentUrl },
      redirectUrl: input.redirectUri,
      scope: authorizationScope(input.scope, input.discoveryState),
      state: crypto.randomBytes(16).toString("base64url"),
      resource: input.resource,
    }
  );
  const status = await input.probeStatus(
    authorizationUrl,
    AbortSignal.any([input.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
  );
  // The status only: the URL's query names the client and the redirect. null: refused or failed.
  log.debug("[MCP OAuth] Client document probe answered", { status });
  return status !== null && status >= 200 && status < 400 ? "accepted" : "refused";
}
