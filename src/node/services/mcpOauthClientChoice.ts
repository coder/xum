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
 * uses the document only when the server accepts it. A remote Xum server has two documents to
 * offer, tried in order: its own, then Xum's relay client through the relay page (#8220).
 */

export type ProbeOutcome = "accepted" | "refused";

export interface ClientDocumentProbe {
  outcome: ProbeOutcome;
  /** Whether this Xum server served the candidate document while the probe ran. */
  documentServed: boolean;
}

type CandidateKind = ClientDocumentCandidate["kind"];

/** The client a sign-in uses: a plugin's, a document candidate, or a registered one (DCR). */
export type FlowClientChoice<C> = "plugin" | { document: C } | "dcr";

/** The clients the authorization server takes (serverClientFacts). */
export interface ServerClientFacts {
  /** The server advertises client_id_metadata_document_supported. */
  serverAcceptsDocuments: boolean;
  /** The server advertises a registration_endpoint (DCR). */
  serverRegistersClients: boolean;
}

export interface FlowClientFacts<C extends { kind: CandidateKind }> extends ServerClientFacts {
  hasPluginClient: boolean;
  /** The documents the sign-in can offer, the preferred first (clientDocumentCandidates). */
  candidates: readonly C[];
}

/** Whether a probe shows that the server accepts the candidate document. */
const PROBE_PROVES_DOCUMENT: Record<CandidateKind, (probe: ClientDocumentProbe) => boolean> = {
  shared: (probe) => probe.outcome === "accepted",
  // An accepted request alone proves little here: a server can answer before it reads the
  // client (a login page first). Xum serves this document itself, so it also requires that the
  // server fetched it during the probe. A server that cached the document fetches nothing, so
  // a repeat sign-in within its cache lifetime (coder/faucet: 5 minutes) uses the next
  // candidate or a registered client instead. Only a server without registration that refuses
  // every later candidate gets this one unproven (chooseFlowClient).
  "self-hosted": (probe) => probe.outcome === "accepted" && probe.documentServed,
  // Xum's relay client document, which the docs site hosts like the shared one.
  relay: (probe) => probe.outcome === "accepted",
};

/**
 * The client a sign-in uses. A plugin's client wins. Otherwise, on a server that accepts
 * documents, Xum probes the candidates in order (probeClientDocument, through `probe`), and the
 * first one that its kind's PROBE_PROVES_DOCUMENT rule proves wins. When none is proven, a
 * server that registers clients gets a registered one (DCR): an unproven document loses to it.
 * A server without registration gets the first candidate whose probe it accepted without proof,
 * else the last candidate. That last candidate needs no probe while no earlier one was
 * accepted, since its refusal could not change the choice: a remote server's sign-in still
 * probes its own document first, which saves the user the relay page's click. An accepted probe
 * of a document the docs site hosts is trusted: a server that answers 200-399 before it reads
 * the client is not told apart, and the sign-in then fails in the browser as before the probe.
 */
export async function chooseFlowClient<C extends { kind: CandidateKind }>(
  facts: FlowClientFacts<C>,
  probe: (candidate: C) => Promise<ClientDocumentProbe>
): Promise<FlowClientChoice<C>> {
  if (facts.hasPluginClient) return "plugin";
  if (!facts.serverAcceptsDocuments) return "dcr";
  // What the sign-in takes when no candidate is proven, in order: a registered client, or on a
  // server without registration each candidate it accepted unproven. An unproven document
  // queued after "dcr" never wins.
  const fallbacks: Array<FlowClientChoice<C>> = facts.serverRegistersClients ? ["dcr"] : [];
  const lastCandidate = facts.candidates.at(-1);
  for (const candidate of facts.candidates) {
    // With nothing to fall back to, this probe's refusal could not change the choice.
    if (candidate === lastCandidate && fallbacks.length === 0) return { document: candidate };
    // In order: a later candidate is probed only when no earlier one was proven.
    const answer = await probe(candidate);
    if (PROBE_PROVES_DOCUMENT[candidate.kind](answer)) return { document: candidate };
    if (answer.outcome === "accepted") fallbacks.push({ document: candidate });
  }
  return fallbacks[0] ?? "dcr";
}

type AuthorizationServerMetadata = NonNullable<OAuthDiscoveryState["authorizationServerMetadata"]>;

/** The facts chooseFlowClient reads from the server's metadata, as the SDK's auth() reads them. */
export function serverClientFacts(
  metadata: AuthorizationServerMetadata | undefined
): ServerClientFacts {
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
