import { describe, expect, spyOn, test } from "bun:test";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/client";
import type { PinnedHttpsStatusProbe } from "@/node/utils/network/pinnedHttpsFetch";
import { log } from "./log";
import {
  chooseFlowClient,
  probeClientDocument,
  type ClientDocumentProbe,
  type FlowClientChoice,
  type FlowClientFacts,
} from "./mcpOauthClientChoice";

describe("chooseFlowClient", () => {
  const accepted: ClientDocumentProbe = { outcome: "accepted", documentServed: false };
  const acceptedAndServed: ClientDocumentProbe = { outcome: "accepted", documentServed: true };
  const refusedButServed: ClientDocumentProbe = { outcome: "refused", documentServed: true };
  const offersBoth = { serverAcceptsDocuments: true, serverRegistersClients: true };

  // [row, plugin client, server facts, candidate, probe, choice]
  test.each<
    [
      string,
      boolean,
      Pick<FlowClientFacts, "serverAcceptsDocuments" | "serverRegistersClients">,
      FlowClientFacts["candidate"],
      ClientDocumentProbe | undefined,
      FlowClientChoice | "probe",
    ]
  >([
    ["a plugin client wins", true, offersBoth, "shared", undefined, "plugin"],
    [
      "a plugin client wins without server support",
      true,
      { serverAcceptsDocuments: false, serverRegistersClients: false },
      undefined,
      undefined,
      "plugin",
    ],
    [
      "no document support registers",
      false,
      { serverAcceptsDocuments: false, serverRegistersClients: true },
      "shared",
      undefined,
      "dcr",
    ],
    ["no candidate registers", false, offersBoth, undefined, undefined, "dcr"],
    [
      "a documents-only server takes the shared document unprobed",
      false,
      { serverAcceptsDocuments: true, serverRegistersClients: false },
      "shared",
      undefined,
      "document",
    ],
    [
      "a documents-only server takes the self-hosted document unprobed",
      false,
      { serverAcceptsDocuments: true, serverRegistersClients: false },
      "self-hosted",
      undefined,
      "document",
    ],
    [
      "a server with both asks for a probe (shared)",
      false,
      offersBoth,
      "shared",
      undefined,
      "probe",
    ],
    [
      "a server with both asks for a probe (self-hosted)",
      false,
      offersBoth,
      "self-hosted",
      undefined,
      "probe",
    ],
    ["an accepted shared document", false, offersBoth, "shared", accepted, "document"],
    [
      "a refused shared document",
      false,
      offersBoth,
      "shared",
      { outcome: "refused", documentServed: false },
      "dcr",
    ],
    [
      "an accepted self-hosted document the server fetched",
      false,
      offersBoth,
      "self-hosted",
      acceptedAndServed,
      "document",
    ],
    [
      "an accepted self-hosted document the server did not fetch",
      false,
      offersBoth,
      "self-hosted",
      accepted,
      "dcr",
    ],
    [
      "a refused self-hosted document the server fetched",
      false,
      offersBoth,
      "self-hosted",
      refusedButServed,
      "dcr",
    ],
  ])("%s", (_row, hasPluginClient, server, candidate, probe, choice) => {
    expect(
      chooseFlowClient({
        hasPluginClient,
        ...server,
        candidate,
        ...(probe !== undefined ? { probe } : {}),
      })
    ).toBe(choice);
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
