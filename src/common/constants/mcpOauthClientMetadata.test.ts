import { describe, expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
// The relay page's own code, as the docs site runs it.
import { relayTarget } from "../../../docs/snippets/oauth-relay.jsx";
import {
  MCP_OAUTH_SERVER_CALLBACK_PATH,
  XUM_HOSTED_CLIENT_METADATA_DOCUMENTS,
  XUM_MCP_OAUTH_CLIENT_ID,
  XUM_MCP_OAUTH_RELAY_CLIENT_ID,
  XUM_MCP_OAUTH_RELAY_URL,
  clientDocumentCandidates,
  clientMetadataDocumentAllows,
  flowIdOfState,
  redirectUriMatches,
  relayState,
  selfHostedClientMetadataDocument,
  type ClientDocumentCandidate,
} from "./mcpOauthClientMetadata";

describe("hosted client ID metadata documents", () => {
  test.each(
    XUM_HOSTED_CLIENT_METADATA_DOCUMENTS.map((document) => [document.client_id, document] as const)
  )("the file served at %s is the document Xum signs in with", async (clientId, document) => {
    // The docs site serves docs/<path> at <origin>/<path>, so the client ID names the file.
    const hostedPath = path.join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "docs",
      new URL(clientId).pathname
    );
    const raw = await fs.readFile(hostedPath, "utf-8");
    const hosted = JSON.parse(raw) as Record<string, unknown>;
    expect(hosted).toEqual(document);
    // Authorization servers refuse a larger document (coder/faucet: 5 KiB) and one with a
    // shared secret (CIMD draft-03 §4.1).
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(5 * 1024);
    expect(Object.keys(hosted).filter((key) => key.startsWith("client_secret"))).toEqual([]);
  });
});

describe("clientMetadataDocumentAllows", () => {
  test.each([
    ["the desktop loopback callback on any port", "http://127.0.0.1:49152/callback", true],
    ["a listed redirect exactly", "http://127.0.0.1/callback", true],
    ["a local server-mode origin", "http://localhost:5173/auth/mcp-oauth/callback", true],
    ["a local server-mode IP origin", "http://127.0.0.1:3000/auth/mcp-oauth/callback", true],
    ["a remote server-mode origin", "https://xum.example/auth/mcp-oauth/callback", false],
    ["another path", "http://127.0.0.1:49152/other", false],
    ["a longer path", "http://127.0.0.1:49152/x/callback", false],
    ["another loopback host", "http://localhost:49152/callback", false],
    ["https on loopback with a port", "https://127.0.0.1:49152/callback", false],
    ["an added query", "http://127.0.0.1:49152/callback?x=1", false],
    ["an empty port", "http://127.0.0.1:/callback", false],
    // Only the relay client lists it: a desktop client's code never leaves this machine.
    ["the relay page", XUM_MCP_OAUTH_RELAY_URL, false],
  ] as const)("%s", (_name, redirectUri, allowed) => {
    expect(clientMetadataDocumentAllows(redirectUri)).toBe(allowed);
  });
});

describe("redirectUriMatches", () => {
  test.each([
    ["an exact https URI", "https://app.example/cb", "https://app.example/cb", true],
    ["https with a port added", "https://app.example/cb", "https://app.example:8443/cb", false],
    ["non-loopback http with a port", "http://app.example/cb", "http://app.example:8080/cb", false],
    ["IPv6 loopback with a port", "http://[::1]/cb", "http://[::1]:5000/cb", true],
    [
      "a host that starts like a loopback host",
      "http://localhost.example/cb",
      "http://localhost.example:5000/cb",
      false,
    ],
  ] as const)("%s", (_name, registered, requested, matches) => {
    expect(redirectUriMatches(registered, requested)).toBe(matches);
  });
});

describe("clientDocumentCandidates", () => {
  const shared = (redirectUri: string): ClientDocumentCandidate[] => [
    { kind: "shared", url: XUM_MCP_OAUTH_CLIENT_ID, redirectUri },
  ];
  // The server's own document, then the shared one through the relay page (#8220).
  const remote = (origin: string): ClientDocumentCandidate[] => [
    {
      kind: "self-hosted",
      url: `${origin}/oauth/client-metadata.json`,
      redirectUri: `${origin}/auth/mcp-oauth/callback`,
      origin,
    },
    {
      kind: "relay",
      url: XUM_MCP_OAUTH_RELAY_CLIENT_ID,
      redirectUri: XUM_MCP_OAUTH_RELAY_URL,
      origin,
    },
  ];
  test.each<[string, string, ClientDocumentCandidate[]]>([
    [
      "the desktop loopback callback",
      "http://127.0.0.1:49152/callback",
      shared("http://127.0.0.1:49152/callback"),
    ],
    [
      "local server mode",
      "http://localhost:5173/auth/mcp-oauth/callback",
      shared("http://localhost:5173/auth/mcp-oauth/callback"),
    ],
    [
      "a remote https origin",
      "https://xum.example/auth/mcp-oauth/callback",
      remote("https://xum.example"),
    ],
    [
      "a remote https origin with a port",
      "https://xum.example:8443/auth/mcp-oauth/callback",
      remote("https://xum.example:8443"),
    ],
    ["a remote http origin", "http://xum.example/auth/mcp-oauth/callback", []],
    ["an https loopback origin", "https://localhost:8443/auth/mcp-oauth/callback", []],
    ["an https IPv6 loopback origin", "https://[::1]:8443/auth/mcp-oauth/callback", []],
    ["another https path", "https://xum.example/callback", []],
    ["an https callback with a query", "https://xum.example/auth/mcp-oauth/callback?x=1", []],
    // A document lists the exact string a sign-in sends.
    ["an unnormalized https origin", "https://xum.example:443/auth/mcp-oauth/callback", []],
    ["not a URL", "not a url", []],
  ])("%s", (_name, callbackUri, candidates) => {
    expect(clientDocumentCandidates(callbackUri)).toEqual(candidates);
  });
});

describe("the relay page (#8220)", () => {
  const flowId = "3f2c9d6e-1b7a-4c5d-8e9f-0a1b2c3d4e5f";

  /** The URL the authorization server sends the browser to: the relay with these parameters. */
  function relayHref(params: Record<string, string>): string {
    const url = new URL(XUM_MCP_OAUTH_RELAY_URL);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.href;
  }

  test.each([
    ["an origin", "https://xum.example"],
    ["an origin with a port", "https://xum.example:8443"],
    ["an internationalized host", new URL("https://bücher.example").origin],
    // Its base64 has a "+", which base64url spells "-".
    ["a host whose base64 is not URL-safe", "https://abc~.example"],
  ])("sends the browser to the callback of the Xum server at %s", (_name, origin) => {
    const href = relayHref({
      code: "the-code",
      state: relayState(flowId, origin),
      iss: "https://as.example",
    });
    const target = relayTarget(href);
    expect(target?.origin).toBe(origin);
    // The authorization server's query, unchanged, on the server-mode callback route.
    expect(target?.continueUrl).toBe(
      `${origin}${MCP_OAUTH_SERVER_CALLBACK_PATH}${new URL(href).search}`
    );
    const forwarded = new URL(target?.continueUrl ?? "").searchParams;
    expect(flowIdOfState(forwarded.get("state") ?? "")).toBe(flowId);
  });

  test("forwards an error response, which the Xum server then shows", () => {
    const href = relayHref({
      error: "access_denied",
      error_description: "The user said no",
      state: relayState(flowId, "https://xum.example"),
    });
    const forwarded = new URL(relayTarget(href)?.continueUrl ?? "").searchParams;
    expect(forwarded.get("error")).toBe("access_denied");
    expect(forwarded.get("error_description")).toBe("The user said no");
  });

  const encoded = (text: string) => Buffer.from(text).toString("base64url");
  test.each([
    ["no state", undefined],
    ["a state without an origin", flowId],
    ["a state with another part", `${relayState(flowId, "https://xum.example")}.x`],
    ["a state without a flow ID", `.${encoded("https://xum.example")}`],
    ["an origin that is not base64url", `${flowId}.aHR0cHM6Ly94dW0uZXhhbXBsZQ==`],
    ["an origin of impossible base64 length", `${flowId}.a`],
    ["an http origin", relayState(flowId, "http://xum.example")],
    ["a URL with a path", relayState(flowId, "https://xum.example/evil")],
    ["a URL with a trailing slash", relayState(flowId, "https://xum.example/")],
    ["a URL with a user", relayState(flowId, "https://user@xum.example")],
    ["the default port spelled out", relayState(flowId, "https://xum.example:443")],
    ["an uppercase origin", relayState(flowId, "HTTPS://XUM.EXAMPLE")],
    ["a script URL", relayState(flowId, "javascript:alert(1)")],
    ["text that is not a URL", relayState(flowId, "xum.example")],
  ])("offers no link for %s", (_name, state) => {
    expect(relayTarget(relayHref(state === undefined ? { code: "c" } : { code: "c", state }))).toBe(
      null
    );
  });

  test("a state without a relay part names its whole self as the flow", () => {
    expect(flowIdOfState(flowId)).toBe(flowId);
  });
});

describe("selfHostedClientMetadataDocument", () => {
  test("lists exactly the client ID and redirect URI that a sign-in from the origin sends", () => {
    const origin = "https://xum.example:8443";
    const document = selfHostedClientMetadataDocument(origin);
    const redirectUri = `${origin}/auth/mcp-oauth/callback`;
    const candidate = clientDocumentCandidates(redirectUri)[0];
    expect(candidate?.kind).toBe("self-hosted");
    expect(document?.client_id).toBe(candidate?.url);
    expect(document?.redirect_uris).toEqual([redirectUri]);
    expect(candidate?.redirectUri).toBe(redirectUri);
    // CIMD draft-03 §10.2: the redirect URI is on the client ID's origin.
    expect(new URL(document?.client_id ?? "").origin).toBe(origin);
    expect(document?.client_uri).toBe(origin);
  });

  test.each([
    ["an http origin", "http://xum.example"],
    ["a local origin, which the shared document covers", "http://localhost:3000"],
    ["an https loopback origin", "https://127.0.0.1:8443"],
  ])("serves none for %s", (_name, origin) => {
    expect(selfHostedClientMetadataDocument(origin)).toBeUndefined();
  });
});
