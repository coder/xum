import { describe, expect, spyOn, test } from "bun:test";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/client";
import type { PinnedHttpsStatusProbe } from "@/node/utils/network/pinnedHttpsFetch";
import { log } from "./log";
import type { ClientDocumentCandidate } from "@/common/constants/mcpOauthClientMetadata";
import {
  chooseFlowClient,
  probeClientDocument,
  type ClientDocumentProbe,
  type ServerClientFacts,
} from "./mcpOauthClientChoice";

describe("chooseFlowClient", () => {
  type Kind = ClientDocumentCandidate["kind"];
  const accepted: ClientDocumentProbe = { outcome: "accepted", documentServed: false };
  const acceptedAndServed: ClientDocumentProbe = { outcome: "accepted", documentServed: true };
  const refused: ClientDocumentProbe = { outcome: "refused", documentServed: false };
  const refusedButServed: ClientDocumentProbe = { outcome: "refused", documentServed: true };
  const offersBoth = { serverAcceptsDocuments: true, serverRegistersClients: true };
  const documentsOnly = { serverAcceptsDocuments: true, serverRegistersClients: false };
  // clientDocumentCandidates for a loopback callback, and for a remote https origin.
  const local: Kind[] = ["shared"];
  const remote: Kind[] = ["self-hosted", "relay"];

  // [row, plugin client, server facts, candidates, probe answers, choice, candidates probed]
  test.each<
    [
      string,
      boolean,
      ServerClientFacts,
      Kind[],
      Partial<Record<Kind, ClientDocumentProbe>>,
      "plugin" | Kind | "dcr",
      Kind[],
    ]
  >([
    ["a plugin client wins", true, offersBoth, local, {}, "plugin", []],
    [
      "a plugin client wins without server support",
      true,
      { serverAcceptsDocuments: false, serverRegistersClients: false },
      [],
      {},
      "plugin",
      [],
    ],
    [
      "no document support registers",
      false,
      { serverAcceptsDocuments: false, serverRegistersClients: true },
      remote,
      {},
      "dcr",
      [],
    ],
    ["no candidate registers", false, offersBoth, [], {}, "dcr", []],
    [
      "a documents-only server takes the shared document unprobed",
      false,
      documentsOnly,
      local,
      {},
      "shared",
      [],
    ],
    [
      "an accepted shared document",
      false,
      offersBoth,
      local,
      { shared: accepted },
      "shared",
      ["shared"],
    ],
    [
      "a refused shared document registers",
      false,
      offersBoth,
      local,
      { shared: refused },
      "dcr",
      ["shared"],
    ],
    [
      "an accepted self-hosted document the server fetched",
      false,
      offersBoth,
      remote,
      { "self-hosted": acceptedAndServed },
      "self-hosted",
      ["self-hosted"],
    ],
    [
      "a refused self-hosted document, then an accepted relay",
      false,
      offersBoth,
      remote,
      { "self-hosted": refused, relay: accepted },
      "relay",
      remote,
    ],
    [
      "an accepted self-hosted document the server did not fetch, then an accepted relay",
      false,
      offersBoth,
      remote,
      { "self-hosted": accepted, relay: accepted },
      "relay",
      remote,
    ],
    [
      "a refused self-hosted document the server fetched, then an accepted relay",
      false,
      offersBoth,
      remote,
      { "self-hosted": refusedButServed, relay: accepted },
      "relay",
      remote,
    ],
    [
      "a refused self-hosted document and a refused relay register",
      false,
      offersBoth,
      remote,
      { "self-hosted": refused, relay: refused },
      "dcr",
      remote,
    ],
    [
      "a documents-only server takes the self-hosted document it fetched",
      false,
      documentsOnly,
      remote,
      { "self-hosted": acceptedAndServed },
      "self-hosted",
      ["self-hosted"],
    ],
    // A server that supports only documents, reached from behind a login (#8220).
    [
      "a documents-only server that cannot fetch the self-hosted document takes the relay unprobed",
      false,
      documentsOnly,
      remote,
      { "self-hosted": refused },
      "relay",
      ["self-hosted"],
    ],
    // A documents-only server that cached the self-hosted document (so fetched nothing during
    // the probe) and accepts no relay sign-in: the accepted self-hosted document beats a relay
    // that would fail in the browser.
    [
      "a documents-only server that accepts the self-hosted document unfetched and refuses the relay",
      false,
      documentsOnly,
      remote,
      { "self-hosted": accepted, relay: refused },
      "self-hosted",
      remote,
    ],
    [
      "a documents-only server that accepts the self-hosted document unfetched and the relay",
      false,
      documentsOnly,
      remote,
      { "self-hosted": accepted, relay: accepted },
      "relay",
      remote,
    ],
  ])("%s", async (_row, hasPluginClient, server, kinds, answers, expected, expectedProbes) => {
    const probed: Kind[] = [];
    const choice = await chooseFlowClient(
      { hasPluginClient, ...server, candidates: kinds.map((kind) => ({ kind })) },
      (candidate) => {
        probed.push(candidate.kind);
        const answer = answers[candidate.kind];
        if (answer === undefined) throw new Error(`Unexpected probe of ${candidate.kind}`);
        return Promise.resolve(answer);
      }
    );
    expect(typeof choice === "string" ? choice : choice.document.kind).toBe(expected);
    expect(probed).toEqual(expectedProbes);
  });
});

describe("probeClientDocument", () => {
  const discoveryState: OAuthDiscoveryState = {
    authorizationServerUrl: "https://as.example/",
    authorizationServerMetadata: {
      issuer: "https://as.example/",
      authorization_endpoint: "https://as.example/oauth/authorize",
      token_endpoint: "https://as.example/oauth/token",
      response_types_supported: ["code"],
    },
  };
  const redirectUri = "http://127.0.0.1:49152/callback";

  function probeWith(probeStatus: PinnedHttpsStatusProbe, signal = new AbortController().signal) {
    return probeClientDocument({
      discoveryState,
      documentUrl: "https://xum.example/oauth/client-metadata.json",
      redirectUri,
      scope: "chat",
      resource: "https://mcp.example/mcp",
      probeStatus,
      signal,
    });
  }

  function answering(status: number | null): PinnedHttpsStatusProbe {
    return () => Promise.resolve(status);
  }

  test.each([
    [200, "accepted"],
    [302, "accepted"],
    [303, "accepted"],
    [399, "accepted"],
    [400, "refused"],
    [401, "refused"],
    [404, "refused"],
    [500, "refused"],
  ] as const)("a %i answer reads as %s", async (status, outcome) => {
    expect(await probeWith(answering(status))).toBe(outcome);
  });

  test("a refused target or a failed request (null) reads as refused", async () => {
    expect(await probeWith(answering(null))).toBe("refused");
  });

  test("the caller's signal ends the probe", async () => {
    const controller = new AbortController();
    let probing!: (signal: AbortSignal) => void;
    const probeSignal = new Promise<AbortSignal>((resolve) => (probing = resolve));
    const outcome = probeWith((_url, signal) => {
      probing(signal);
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(null), { once: true })
      );
    }, controller.signal);
    const signal = await probeSignal;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(await outcome).toBe("refused");
    expect(signal.aborted).toBe(true);
  });

  test("logs neither the request URL nor its query", async () => {
    const debug = spyOn(log, "debug");
    try {
      let requested = "";
      await probeWith((url) => {
        requested = String(url);
        return Promise.resolve(303);
      });
      expect(new URL(requested).searchParams.get("redirect_uri")).toBe(redirectUri);
      const logged = JSON.stringify(debug.mock.calls);
      expect(logged).not.toContain("as.example");
      expect(logged).not.toContain(encodeURIComponent(redirectUri));
      expect(logged).not.toContain(redirectUri);
    } finally {
      debug.mockRestore();
    }
  });
});
