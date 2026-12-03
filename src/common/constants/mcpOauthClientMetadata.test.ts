import { describe, expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
import {
  XUM_MCP_OAUTH_CLIENT_ID,
  XUM_MCP_OAUTH_CLIENT_METADATA,
  clientDocumentCandidate,
  clientMetadataDocumentAllows,
  redirectUriMatches,
  selfHostedClientMetadataDocument,
} from "./mcpOauthClientMetadata";

describe("hosted client ID metadata document", () => {
  // The docs site serves docs/<path> at <origin>/<path>, so the client ID names the file.
  const hostedPath = path.join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "docs",
    new URL(XUM_MCP_OAUTH_CLIENT_ID).pathname
  );

  test("the file served at the client ID is the document Xum signs in with", async () => {
    const raw = await fs.readFile(hostedPath, "utf-8");
    const hosted = JSON.parse(raw) as Record<string, unknown>;
    expect(hosted).toEqual(XUM_MCP_OAUTH_CLIENT_METADATA);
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

describe("clientDocumentCandidate", () => {
  const shared = { kind: "shared", url: XUM_MCP_OAUTH_CLIENT_ID } as const;
  test.each([
    ["the desktop loopback callback", "http://127.0.0.1:49152/callback", shared],
    ["local server mode", "http://localhost:5173/auth/mcp-oauth/callback", shared],
    [
      "a remote https origin",
      "https://xum.example/auth/mcp-oauth/callback",
      {
        kind: "self-hosted",
        url: "https://xum.example/oauth/client-metadata.json",
        origin: "https://xum.example",
      },
    ],
    [
      "a remote https origin with a port",
      "https://xum.example:8443/auth/mcp-oauth/callback",
      {
        kind: "self-hosted",
        url: "https://xum.example:8443/oauth/client-metadata.json",
        origin: "https://xum.example:8443",
      },
    ],
    ["a remote http origin", "http://xum.example/auth/mcp-oauth/callback", undefined],
    ["an https loopback origin", "https://localhost:8443/auth/mcp-oauth/callback", undefined],
    ["an https IPv6 loopback origin", "https://[::1]:8443/auth/mcp-oauth/callback", undefined],
    ["another https path", "https://xum.example/callback", undefined],
    [
      "an https callback with a query",
      "https://xum.example/auth/mcp-oauth/callback?x=1",
      undefined,
    ],
    // A document lists the exact string a sign-in sends.
    ["an unnormalized https origin", "https://xum.example:443/auth/mcp-oauth/callback", undefined],
    ["not a URL", "not a url", undefined],
  ] as const)("%s", (_name, redirectUri, candidate) => {
    expect(clientDocumentCandidate(redirectUri)).toEqual(candidate);
  });
});

describe("selfHostedClientMetadataDocument", () => {
  test("lists exactly the client ID and redirect URI that a sign-in from the origin sends", () => {
    const origin = "https://xum.example:8443";
    const document = selfHostedClientMetadataDocument(origin);
    const redirectUri = `${origin}/auth/mcp-oauth/callback`;
    const candidate = clientDocumentCandidate(redirectUri);
    expect(candidate?.kind).toBe("self-hosted");
    expect(document?.client_id).toBe(candidate?.url);
    expect(document?.redirect_uris).toEqual([redirectUri]);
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
