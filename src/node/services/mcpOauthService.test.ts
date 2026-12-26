import { CredentialBroker } from "@/node/services/credentialBroker/credentialBroker";
import { FakeBroker } from "@/node/services/credentialBroker/fakeBroker.testHarness";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createServer, Server, type ServerResponse } from "http";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { Config } from "@/node/config";
import { MCPConfigService } from "./mcpConfigService";
import { log } from "./log";
import {
  McpOauthService,
  parseBearerWwwAuthenticate,
  probeServerForBearerChallenge,
  resolveOAuthScope,
} from "./mcpOauthService";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Ok } from "@/common/types/result";
import {
  SELF_HOSTED_CLIENT_METADATA_PATH,
  XUM_HOSTED_CLIENT_METADATA_DOCUMENTS,
  XUM_MCP_OAUTH_CLIENT_METADATA,
  XUM_MCP_OAUTH_CLIENT_ID,
  XUM_MCP_OAUTH_RELAY_CLIENT_ID,
  XUM_MCP_OAUTH_RELAY_URL,
  redirectUriMatches,
  selfHostedClientMetadataDocument,
} from "@/common/constants/mcpOauthClientMetadata";
// The relay page's own code (https://xum.cdr.dev/oauth/relay), as the docs site runs it.
import { relayTarget } from "../../../docs/snippets/oauth-relay.jsx";
import superblinkMetadata from "./__fixtures__/superblinkAuthorizationServerMetadata.json";
import type { TelemetryService } from "@/node/services/telemetryService";
import type { Result } from "@/common/types/result";
import type { MCPServerOAuthConfig } from "@/common/types/mcp";
import type {
  MCPOAuthClientInformation,
  MCPOAuthStoredCredentials,
  MCPOAuthTokens,
} from "@/common/types/mcpOauth";
import type { PinnedHttpsStatusProbe } from "@/node/utils/network/pinnedHttpsFetch";

interface StoreSnapshot {
  version: 2;
  entries: Record<string, MCPOAuthStoredCredentials>;
}

function getStoreFilePath(xumHome: string): string {
  return path.join(xumHome, "mcp-oauth.json");
}

describe("McpOauthService store", () => {
  let xumHome: string;
  let projectPath: string;
  let config: Config;
  let mcpConfigService: MCPConfigService;
  let service: McpOauthService;

  const serverName = "test-server";
  const serverUrl = "https://example.com";

  beforeEach(async () => {
    xumHome = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-oauth-home-"));
    projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-oauth-project-"));

    config = new Config(xumHome);
    mcpConfigService = new MCPConfigService(config);
    service = new McpOauthService(config, mcpConfigService);

    const addResult = await mcpConfigService.addServer(serverName, {
      transport: "http",
      url: serverUrl,
    });
    expect(addResult).toEqual({ success: true, data: undefined });
  });

  afterEach(async () => {
    await service.dispose();
    await fs.rm(xumHome, { recursive: true, force: true });
    await fs.rm(projectPath, { recursive: true, force: true });
  });

  async function readStoreFile(): Promise<StoreSnapshot> {
    const raw = await fs.readFile(getStoreFilePath(xumHome), "utf-8");
    return JSON.parse(raw) as StoreSnapshot;
  }

  async function seedStoredCredentials(input: {
    clientInformation: MCPOAuthClientInformation;
    tokens: MCPOAuthTokens;
  }): Promise<void> {
    await fs.writeFile(
      getStoreFilePath(xumHome),
      JSON.stringify({
        version: 2,
        entries: {
          "https://example.com/": {
            serverUrl,
            updatedAtMs: Date.now(),
            clientInformation: input.clientInformation,
            tokens: input.tokens,
          },
        },
      }),
      "utf-8"
    );
  }

  /**
   * The entry of `serverUrl` as the service writes it back: seeded next to a second server,
   * which is then signed out, so the service parses the file and rewrites it.
   */
  async function rewrittenEntry(input: {
    clientInformation: MCPOAuthClientInformation;
    tokens: MCPOAuthTokens;
  }): Promise<MCPOAuthStoredCredentials> {
    const other = "https://other.example.com/";
    await fs.writeFile(
      getStoreFilePath(xumHome),
      JSON.stringify({
        version: 2,
        entries: {
          "https://example.com/": { serverUrl, updatedAtMs: Date.now(), ...input },
          [other]: { serverUrl: other, updatedAtMs: Date.now(), ...input },
        },
      }),
      "utf-8"
    );
    expect(await service.logout({ serverUrl: other })).toEqual({ success: true, data: undefined });
    const { entries } = await readStoreFile();
    expect(Object.keys(entries)).toEqual(["https://example.com/"]);
    return entries["https://example.com/"];
  }

  test("a server name that is an Object.prototype key is not a configured server (#5740)", async () => {
    // Without the fix these lookups read Object.prototype.toString as a server with no URL.
    for (const name of ["toString", "constructor"]) {
      expect(await service.getProjectAuthStatus({ projectPath, serverName: name })).toEqual({
        isLoggedIn: false,
        hasRefreshToken: false,
      });
      expect(await service.logoutProjectServer({ projectPath, serverName: name })).toEqual(
        Ok(undefined)
      );
      expect(await service.startDesktopFlow({ projectPath, serverName: name })).toEqual({
        success: false,
        error: "MCP server not found",
      });
    }
  });

  test("reading corrupt JSON store self-heals to empty", async () => {
    await fs.writeFile(getStoreFilePath(xumHome), "{ definitely not valid json", "utf-8");

    const status = await service.getAuthStatus({ serverUrl });
    expect(status).toEqual({
      serverUrl: "https://example.com/",
      isLoggedIn: false,
      hasRefreshToken: false,
      scope: undefined,
      updatedAtMs: undefined,
    });

    // The invalid store file should be overwritten with a minimal empty store.
    expect(await readStoreFile()).toEqual({ version: 2, entries: {} });
  });

  test("migrates v1 store to v2 (dedupes by updatedAtMs)", async () => {
    const otherProjectPath = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-oauth-project2-"));

    try {
      const v1Store = {
        version: 1,
        entries: {
          [projectPath]: {
            // Older duplicate for the same server URL.
            [serverName]: {
              serverUrl,
              updatedAtMs: 1_000,
              clientInformation: {
                client_id: "client-id-old",
              },
              tokens: {
                access_token: "access-token-old",
                token_type: "Bearer",
                refresh_token: "refresh-token-old",
              },
            },
            // Newer duplicate for the same server URL.
            duplicate: {
              serverUrl,
              updatedAtMs: 2_000,
              clientInformation: {
                client_id: "client-id-new",
              },
              tokens: {
                access_token: "access-token-new",
                token_type: "Bearer",
                refresh_token: "refresh-token-new",
              },
            },
          },
          [otherProjectPath]: {
            other: {
              serverUrl: "https://other.example.com/mcp/",
              updatedAtMs: 1_500,
              clientInformation: {
                client_id: "client-id-other",
              },
              tokens: {
                access_token: "access-token-other",
                token_type: "Bearer",
              },
            },
          },
        },
      };

      await fs.writeFile(getStoreFilePath(xumHome), JSON.stringify(v1Store), "utf-8");

      // Trigger store load + migration.
      await service.getAuthStatus({ serverUrl });

      expect(await readStoreFile()).toEqual({
        version: 2,
        entries: {
          "https://example.com/": {
            serverUrl: "https://example.com/",
            updatedAtMs: 2_000,
            clientInformation: {
              client_id: "client-id-new",
            },
            tokens: {
              access_token: "access-token-new",
              token_type: "Bearer",
              refresh_token: "refresh-token-new",
            },
          },
          "https://other.example.com/mcp": {
            serverUrl: "https://other.example.com/mcp",
            updatedAtMs: 1_500,
            clientInformation: {
              client_id: "client-id-other",
            },
            tokens: {
              access_token: "access-token-other",
              token_type: "Bearer",
            },
          },
        },
      });
    } finally {
      await fs.rm(otherProjectPath, { recursive: true, force: true });
    }
  });

  test("a corrupt store whose repair cannot be written still serves from memory", async () => {
    if (process.getuid?.() === 0) return; // root ignores the read-only directory
    await fs.writeFile(getStoreFilePath(xumHome), "{ not json");
    await fs.chmod(xumHome, 0o500);
    try {
      expect(await service.hasAuthTokens({ serverUrl })).toBe(false);
      expect((await service.logout({ serverUrl })).success).toBe(true);
    } finally {
      await fs.chmod(xumHome, 0o700);
    }
  });

  test("a sign-out whose store write fails can be retried (#6122)", async () => {
    if (process.getuid?.() === 0) return; // root ignores the read-only directory
    await seedStoredCredentials({
      clientInformation: { client_id: "client-id" },
      tokens: { access_token: "access-token", token_type: "Bearer" },
    });
    expect(await service.hasAuthTokens({ serverUrl })).toBe(true);
    await fs.chmod(xumHome, 0o500);
    try {
      expect((await service.logout({ serverUrl })).success).toBe(false);
    } finally {
      await fs.chmod(xumHome, 0o700);
    }
    // The failed write did not remove the credentials: they still read as stored, and the
    // retry writes the sign-out.
    expect(await service.hasAuthTokens({ serverUrl })).toBe(true);
    expect((await service.logout({ serverUrl })).success).toBe(true);
    expect(Object.keys((await readStoreFile()).entries)).toEqual([]);
  });

  test("set/get/clear works via hasAuthTokens + logout", async () => {
    const populatedStore = {
      version: 2,
      entries: {
        "https://example.com/": {
          serverUrl,
          updatedAtMs: Date.now(),
          clientInformation: {
            client_id: "client-id",
          },
          tokens: {
            access_token: "access-token",
            token_type: "Bearer",
            refresh_token: "refresh-token",
            scope: "mcp.read",
          },
        },
      },
    };
    await fs.writeFile(getStoreFilePath(xumHome), JSON.stringify(populatedStore), "utf-8");

    expect(
      await service.hasAuthTokens({
        serverUrl,
      })
    ).toBe(true);

    const status = await service.getAuthStatus({ serverUrl });
    expect(typeof status.updatedAtMs).toBe("number");
    expect(status).toEqual({
      serverUrl: "https://example.com/",
      isLoggedIn: true,
      hasRefreshToken: true,
      scope: "mcp.read",
      updatedAtMs: status.updatedAtMs,
    });

    const logoutResult = await service.logout({ serverUrl });
    expect(logoutResult).toEqual({ success: true, data: undefined });

    expect(
      await service.hasAuthTokens({
        serverUrl,
      })
    ).toBe(false);

    expect(await readStoreFile()).toEqual({ version: 2, entries: {} });
  });

  // Regression test: the legacy @ai-sdk/mcp auth() only used a stored
  // refresh_token when the persisted tokens/clientInformation retained the
  // authorization_server + token_endpoint binding it saved. Stripping them
  // during store parsing made auth() invalidate the tokens and demand
  // interactive re-login after every app restart. The official SDK v2 ignores
  // these fields (it stamps `issuer` instead), but the store must keep
  // round-tripping them so downgrading Xum does not break token refresh.
  test("authorization server binding survives store round-trip", async () => {
    const binding = {
      authorization_server: "https://auth.example.com/",
      token_endpoint: "https://auth.example.com/token",
    };
    const entry = await rewrittenEntry({
      clientInformation: { client_id: "client-id", ...binding },
      tokens: {
        access_token: "access-token",
        token_type: "Bearer",
        refresh_token: "refresh-token",
        ...binding,
      },
    });
    expect(entry.tokens).toMatchObject({ refresh_token: "refresh-token", ...binding });
    expect(entry.clientInformation).toMatchObject(binding);
  });

  test.each([
    // Corrupted: not a parseable URL.
    "not a url",
    // Parseable but rejected by the MCP SDK's SafeUrlSchema; must be dropped
    // for self-healing rather than surfacing as a metadata mismatch in auth().
    "javascript:alert(1)",
    "data:text/plain,x",
    "vbscript:x",
    // Parseable non-http(s) scheme: OAuth endpoints are always http(s).
    "ftp://auth.example.com/",
  ])("invalid authorization server binding %j is dropped as a pair", async (badUrl) => {
    const entry = await rewrittenEntry({
      clientInformation: { client_id: "client-id" },
      tokens: {
        access_token: "access-token",
        token_type: "Bearer",
        refresh_token: "refresh-token",
        authorization_server: badUrl,
        token_endpoint: "https://auth.example.com/token",
      },
    });
    expect(entry.tokens).toEqual({
      access_token: "access-token",
      token_type: "Bearer",
      refresh_token: "refresh-token",
    });
  });
});

describe("parseBearerWwwAuthenticate", () => {
  test("extracts scope and resource_metadata", () => {
    const header =
      'Bearer realm="example", scope="mcp.read mcp.write", resource_metadata="https://example.com/.well-known/oauth-protected-resource"';

    const challenge = parseBearerWwwAuthenticate(header);
    expect(challenge).not.toBeNull();
    expect(challenge?.scope).toBe("mcp.read mcp.write");
    expect(challenge?.resourceMetadataUrl?.toString()).toBe(
      "https://example.com/.well-known/oauth-protected-resource"
    );
  });

  test("extracts unquoted scope and resource_metadata", () => {
    const header =
      "Bearer scope=mcp.read resource_metadata=http://example.com/.well-known/oauth-protected-resource";

    const challenge = parseBearerWwwAuthenticate(header);
    expect(challenge).not.toBeNull();
    expect(challenge?.scope).toBe("mcp.read");
    expect(challenge?.resourceMetadataUrl?.toString()).toBe(
      "http://example.com/.well-known/oauth-protected-resource"
    );
  });

  test("returns null for non-bearer challenges", () => {
    expect(parseBearerWwwAuthenticate('Basic realm="example"')).toBeNull();
  });

  test("ignores invalid resource_metadata URLs", () => {
    const header = 'Bearer scope="mcp.read" resource_metadata="not a url"';

    const challenge = parseBearerWwwAuthenticate(header);
    expect(challenge).not.toBeNull();
    expect(challenge?.scope).toBe("mcp.read");
    expect(challenge?.resourceMetadataUrl).toBeUndefined();
  });
});

describe("probeServerForBearerChallenge", () => {
  test("prefers POST for http servers that reject GET", async () => {
    let resourceMetadataUrl = "";
    const seenMethods: string[] = [];

    const server = createServer((req, res) => {
      seenMethods.push(req.method ?? "UNKNOWN");
      res.statusCode = req.method === "POST" ? 401 : 405;
      if (req.method === "POST") {
        res.setHeader(
          "WWW-Authenticate",
          `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`
        );
      }
      res.end(req.method === "POST" ? "Unauthorized" : "Method Not Allowed");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind probe test server");
      }

      const baseUrl = `http://127.0.0.1:${address.port}/mcp`;
      resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;

      const challenge = await probeServerForBearerChallenge({
        serverUrl: baseUrl,
        transport: "http",
      });

      expect(challenge).toMatchObject({
        raw: `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`,
        scope: "mcp.read",
      });
      expect(challenge?.resourceMetadataUrl?.toString()).toBe(resourceMetadataUrl);
      expect(seenMethods).toEqual(["POST"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("falls back to GET for auto servers when POST has no challenge", async () => {
    let resourceMetadataUrl = "";
    const seenMethods: string[] = [];

    const server = createServer((req, res) => {
      seenMethods.push(req.method ?? "UNKNOWN");
      if (req.method === "POST") {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }

      res.statusCode = 401;
      res.setHeader(
        "WWW-Authenticate",
        `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`
      );
      res.end("Unauthorized");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind auto probe test server");
      }

      const baseUrl = `http://127.0.0.1:${address.port}/mcp`;
      resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;

      const challenge = await probeServerForBearerChallenge({
        serverUrl: baseUrl,
        transport: "auto",
      });

      expect(challenge).toMatchObject({
        raw: `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`,
        scope: "mcp.read",
      });
      expect(challenge?.resourceMetadataUrl?.toString()).toBe(resourceMetadataUrl);
      expect(seenMethods).toEqual(["POST", "GET"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/** RFC 8414 metadata of a test authorization server at `issuer`. */
function authServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
  };
}

/** A local MCP server (401 at /mcp) that is its own authorization server. */
async function withAuthServer(run: (base: string) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "flow-token", token_type: "Bearer" }));
      return;
    }
    if (pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(authServerMetadata(`http://${req.headers.host ?? ""}`)));
      return;
    }
    res.statusCode = pathname === "/mcp" ? 401 : 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface RotatingAuthServer {
  /** The MCP endpoint. */
  serverUrl: string;
  /** The server's origin: it is its own authorization server. */
  issuer: string;
  /** Each request the token endpoint received, in order. */
  tokenRequests: Array<{ params: URLSearchParams; authorization?: string }>;
  /** How many clients the registration endpoint registered. */
  registrations: number;
  /** Extra fields of every token answer. */
  tokenFields: Record<string, unknown>;
  /** A new grant, as a sign-in mints one. */
  issue(): { access_token: string; refresh_token: string };
  /** Ends the lifetime of every access token issued so far: the MCP endpoint refuses them. */
  expireAccessTokens(): void;
  /** Revokes every grant issued so far: its refresh is answered with invalid_grant. */
  revokeGrants(): void;
  /** The next refresh is answered with this OAuth error. */
  refuseNextRefresh(error: string): void;
  /** Holds the next request to `pathname`; `arrived` settles once the server has it. */
  hold(pathname: "/mcp" | "/token" | "/register"): { arrived: Promise<void>; release: () => void };
}

/**
 * A local MCP server that is its own authorization server and rotates refresh tokens as
 * Cloudflare's workers-oauth-provider does (mcp.notion.com runs it): every refresh mints a new
 * pair, and the grant then accepts only that newest refresh token and the one just presented.
 * `/mcp` answers 202 to an access token that is still alive and 401 to any other request.
 */
async function withRotatingAuthServer(
  run: (fixture: RotatingAuthServer) => Promise<void>,
  options: {
    metadata?: boolean;
    /** Every grant has the same tokens, as the credential broker's references look to Xum. */
    references?: boolean;
  } = {}
): Promise<void> {
  interface Grant {
    current: string;
    previous?: string;
    revoked: boolean;
  }
  const grantOfRefreshToken = new Map<string, Grant>();
  const liveAccessTokens = new Set<string>();
  const holds = new Map<string, Array<{ arrived: () => void; released: Promise<void> }>>();
  const releases: Array<() => void> = [];
  let minted = 0;
  let refusal: string | undefined;
  const mint = (grant: Grant, presented?: string) => {
    if (options.references !== true || minted === 0) minted += 1;
    const tokens = { access_token: `at-${minted}`, refresh_token: `rt-${minted}` };
    grant.previous = presented;
    grant.current = tokens.refresh_token;
    grantOfRefreshToken.set(tokens.refresh_token, grant);
    liveAccessTokens.add(tokens.access_token);
    return tokens;
  };
  const fixture: Omit<RotatingAuthServer, "serverUrl" | "issuer"> = {
    tokenRequests: [],
    registrations: 0,
    tokenFields: {},
    issue: () => mint({ current: "", revoked: false }),
    expireAccessTokens: () => liveAccessTokens.clear(),
    revokeGrants: () => {
      for (const grant of grantOfRefreshToken.values()) grant.revoked = true;
    },
    refuseNextRefresh: (error) => {
      refusal = error;
    },
    hold: (pathname) => {
      let arrived!: () => void;
      const arrival = new Promise<void>((resolve) => (arrived = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      holds.set(pathname, [...(holds.get(pathname) ?? []), { arrived, released }]);
      releases.push(release);
      return { arrived: arrival, release };
    },
  };
  /** The OAuth error of a refresh that presents `refreshToken`, or the grant to rotate. */
  const refreshOutcome = (refreshToken: string): Grant | string => {
    const refused = refusal;
    refusal = undefined;
    if (refused !== undefined) return refused;
    const grant = grantOfRefreshToken.get(refreshToken);
    const accepted =
      grant !== undefined &&
      !grant.revoked &&
      (refreshToken === grant.current || refreshToken === grant.previous);
    return accepted ? grant : "invalid_grant";
  };
  const server = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const pathname = (req.url ?? "/").split("?")[0];
      const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const accepted = liveAccessTokens.has(bearer);
      const held = holds.get(pathname)?.shift();
      if (held !== undefined) {
        held.arrived();
        await held.released;
      }
      const answer = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const issuer = `http://${req.headers.host ?? ""}`;
      if (pathname === "/mcp") {
        res.statusCode = accepted ? 202 : 401;
        res.end();
      } else if (
        pathname === "/.well-known/oauth-authorization-server" &&
        options.metadata !== false
      ) {
        answer(200, { ...authServerMetadata(issuer), registration_endpoint: `${issuer}/register` });
      } else if (pathname === "/register") {
        fixture.registrations += 1;
        answer(201, {
          ...(JSON.parse(body) as object),
          client_id: `registered-${fixture.registrations}`,
        });
      } else if (pathname === "/token") {
        const params = new URLSearchParams(body);
        fixture.tokenRequests.push({ params, authorization: req.headers.authorization });
        const refreshToken = params.get("refresh_token");
        const outcome = refreshToken === null ? undefined : refreshOutcome(refreshToken);
        if (typeof outcome === "string") {
          answer(400, { error: outcome });
          return;
        }
        const tokens = outcome === undefined ? fixture.issue() : mint(outcome, refreshToken ?? "");
        answer(200, { ...tokens, token_type: "Bearer", ...fixture.tokenFields });
      } else {
        res.statusCode = 404;
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind");
    const issuer = `http://127.0.0.1:${address.port}`;
    await run(Object.assign(fixture, { serverUrl: `${issuer}/mcp`, issuer }));
  } finally {
    // A failed test can leave a request held: let it end, so the server can close.
    for (const release of releases) release();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * A connection to `serverUrl`, opened while signed in. The returned function sends one request
 * as the connection sends it: the SDK transport presents the stored bearer, asks Xum's provider
 * to renew it on a 401, and then sends the request once more.
 */
async function connect(
  service: McpOauthService,
  serverUrl: string,
  oauth?: MCPServerOAuthConfig
): Promise<() => Promise<void>> {
  const authProvider = await service.getAuthProviderForServer({ serverUrl, oauth });
  if (authProvider === undefined) throw new Error("Signed out: no provider for the connection");
  return async () => {
    const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider });
    await transport.start();
    try {
      await transport.send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
    } finally {
      await transport.close();
    }
  };
}

/** One request of a new connection to `serverUrl`. */
async function sendRequest(
  service: McpOauthService,
  serverUrl: string,
  oauth?: MCPServerOAuthConfig
): Promise<void> {
  await (
    await connect(service, serverUrl, oauth)
  )();
}

/**
 * The client document probe without the production SSRF guard, which refuses these tests'
 * http loopback fixture servers: a plain fetch that never follows a redirect.
 */
const loopbackStatusProbe: PinnedHttpsStatusProbe = async (url, signal) => {
  try {
    const response = await fetch(url, { redirect: "manual", signal });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
};

describe("McpOauthService OAuth flows", () => {
  let xumHome: string;
  let projectPath: string;
  let config: Config;
  let mcpConfigService: MCPConfigService;
  let service: McpOauthService;

  beforeEach(async () => {
    xumHome = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-oauth-flow-home-"));
    projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-oauth-flow-project-"));

    config = new Config(xumHome);
    mcpConfigService = new MCPConfigService(config);
    service = new McpOauthService(config, mcpConfigService, undefined, undefined, {
      probeStatus: loopbackStatusProbe,
    });
  });

  afterEach(async () => {
    await service.dispose();
    await fs.rm(xumHome, { recursive: true, force: true });
    await fs.rm(projectPath, { recursive: true, force: true });
  });

  describe("sealCredentials", () => {
    const fake = new FakeBroker();
    const broker = new CredentialBroker(fake.launch);
    const storeFile = () => fs.readFile(path.join(xumHome, "mcp-oauth.json"), "utf-8");
    const entry = (serverUrl: string, binding: object = {}) => ({
      serverUrl,
      updatedAtMs: 1,
      clientInformation: { client_id: "client", client_secret: "SYNTH-secret", ...binding },
      tokens: {
        access_token: "SYNTH-access",
        refresh_token: "SYNTH-refresh",
        id_token: "SYNTH-id",
        token_type: "Bearer",
        ...binding,
      },
    });
    const writeStore = (
      ...entries: Array<
        Omit<ReturnType<typeof entry>, "clientInformation"> & { clientInformation: object }
      >
    ) =>
      fs.writeFile(
        path.join(xumHome, "mcp-oauth.json"),
        JSON.stringify({
          version: 2,
          entries: Object.fromEntries(entries.map((value) => [value.serverUrl, value])),
        })
      );
    const binding = {
      authorization_server: "https://auth.test",
      token_endpoint: "https://auth.test/token",
    };

    afterAll(async () => {
      broker.dispose();
      await fake.crash();
    });
    beforeEach(() => fake.values.clear());

    test("moves a sign-in as a whole and binds each secret to its place", async () => {
      await writeStore(entry("https://mcp.test/mcp", binding));
      expect(await service.sealCredentials(broker)).toEqual({ sealed: 3, kept: [] });
      expect(await storeFile()).not.toContain("SYNTH");
      const stored = [...fake.values].map(([id, { value, label: _label, ...use }]) => ({
        id,
        value,
        use,
      }));
      expect(stored.map(({ value, use }) => ({ value, use }))).toEqual([
        {
          value: "SYNTH-access",
          use: {
            origins: ["https://mcp.test"],
            routes: [
              "GET /mcp/",
              "GET /mcp",
              "POST /mcp/",
              "POST /mcp",
              "DELETE /mcp/",
              "DELETE /mcp",
            ],
            follow: true,
            headers: ["authorization"],
          },
        },
        {
          value: "SYNTH-refresh",
          use: {
            exchange: ["https://auth.test/token"],
            grants: { access_token: stored[0].id, refresh_token: "self" },
          },
        },
        { value: "SYNTH-secret", use: { exchange: ["https://auth.test/token"] } },
      ]);
      expect(await service.getAuthStatus({ serverUrl: "https://mcp.test/mcp" })).toMatchObject({
        isLoggedIn: true,
        hasRefreshToken: true,
      });
      expect(await service.sealCredentials(broker)).toEqual({ sealed: 0, kept: [] });
    });

    test("keeps a sign-in whose token endpoint is unknown, and moves the others", async () => {
      await writeStore(entry("https://old.test/mcp"), entry("https://mcp.test/mcp", binding));
      expect(await service.sealCredentials(broker)).toMatchObject({
        sealed: 3,
        kept: [{ serverUrl: "https://old.test/mcp" }],
      });
      const { entries } = JSON.parse(await storeFile()) as { entries: Record<string, unknown> };
      expect(entries["https://old.test/mcp"]).toEqual(entry("https://old.test/mcp"));
      expect(fake.values.size).toBe(3);
    });

    test("mapSecrets puts every secret back, and does not save when nothing changes", async () => {
      const before = entry("https://mcp.test/mcp", binding);
      await writeStore(before);
      await service.sealCredentials(broker);
      await service.mapSecrets((value) => fake.values.get(value)?.value ?? value);
      const { entries } = JSON.parse(await storeFile()) as { entries: Record<string, unknown> };
      // The ID token has no use, so the import dropped it.
      const { id_token: _dropped, ...tokens } = before.tokens;
      expect(entries["https://mcp.test/mcp"]).toMatchObject({ ...before, tokens });

      const { mtimeMs, ino } = await fs.stat(path.join(xumHome, "mcp-oauth.json"));
      await service.mapSecrets((value) => value);
      const after = await fs.stat(path.join(xumHome, "mcp-oauth.json"));
      expect([after.mtimeMs, after.ino]).toEqual([mtimeMs, ino]);
    });

    test("leaves a sign-in that is being renewed until the renewal is saved", async () => {
      await withRotatingAuthServer(async (server) => {
        const tokens = { ...server.issue(), token_type: "Bearer" };
        const stored = entry(server.serverUrl, { ...tokens, token_endpoint: undefined });
        await writeStore({ ...stored, clientInformation: { client_id: "client" } });
        const send = await connect(service, server.serverUrl);
        server.expireAccessTokens();
        const held = server.hold("/token");
        const sent = send();
        await held.arrived;
        expect((await service.sealCredentials(broker)).sealed).toBe(0);
        const replace = mock(() => Promise.resolve());
        const refused = await service.withoutRenewals(replace).catch(String);
        expect(refused).toContain("renewing an MCP sign-in");
        expect(replace).not.toHaveBeenCalled();
        held.release();
        await sent;
        // The renewed pair is stored: the import did not make the renewal drop it.
        expect(await storeFile()).toContain("rt-2");
      });
    });

    test("a renewal waits while the stored secrets are replaced", async () => {
      await withRotatingAuthServer(async (server) => {
        const tokens = { ...server.issue(), token_type: "Bearer" };
        const stored = entry(server.serverUrl, { ...tokens, token_endpoint: undefined });
        await writeStore({ ...stored, clientInformation: { client_id: "client" } });
        const send = await connect(service, server.serverUrl);
        server.expireAccessTokens();
        const refused = server.hold("/mcp");
        let sent: Promise<unknown> | undefined;
        await service.withoutRenewals(async () => {
          sent = send();
          await refused.arrived;
          refused.release();
          // Long enough for a renewal that does not wait to reach the server.
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(server.tokenRequests).toHaveLength(0);
        });
        await sent;
        expect(await storeFile()).toContain("rt-2");
      });
    });
  });

  test("API helpers default global scope and derive callback origins", async () => {
    const flow = { flowId: "id", authorizeUrl: "https://auth", redirectUri: "https://callback" };
    const startServerFlow = spyOn(service, "startServerFlow").mockResolvedValue(Ok(flow));

    await service.startServerFlowForApi(
      { serverName: "server" },
      { origin: "https://app.example.com/settings" }
    );
    expect(startServerFlow).toHaveBeenCalledWith({
      projectPath: xumHome,
      serverName: "server",
      redirectUri: "https://app.example.com/auth/mcp-oauth/callback",
    });

    await service.startServerFlowForApi(
      { projectPath, serverName: "server" },
      { "x-forwarded-host": "proxy.example.com", "x-forwarded-proto": "https" }
    );
    expect(startServerFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({ redirectUri: "https://proxy.example.com/auth/mcp-oauth/callback" })
    );
  });

  test("generates an authorizeUrl with PKCE S256 + RFC 8707 resource", async () => {
    let baseUrl = "";
    let resourceMetadataUrl = "";

    const server = createServer((req, res) => {
      void (async () => {
        const pathname = (req.url ?? "/").split("?")[0];

        if (pathname === "/.well-known/oauth-protected-resource") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              resource: baseUrl,
              authorization_servers: [baseUrl],
            })
          );
          return;
        }

        if (pathname === "/.well-known/oauth-authorization-server") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              // RFC 8414 canonical issuer: no trailing slash at the root.
              // The MCP SDK strictly validates metadata issuer identity.
              issuer: new URL(baseUrl).origin,
              authorization_endpoint: `${baseUrl}authorize`,
              token_endpoint: `${baseUrl}token`,
              registration_endpoint: `${baseUrl}register`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
            })
          );
          return;
        }

        if (pathname === "/register") {
          let raw = "";
          for await (const chunk of req) {
            raw += Buffer.from(chunk as Uint8Array).toString("utf-8");
          }

          const clientMetadata = JSON.parse(raw) as Record<string, unknown>;

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ...clientMetadata,
              client_id: "test-client-id",
            })
          );
          return;
        }

        // Default: act like an MCP server requiring OAuth.
        res.statusCode = 401;
        res.setHeader(
          "WWW-Authenticate",
          `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`
        );
        res.end("Unauthorized");
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind OAuth test server");
      }

      baseUrl = `http://127.0.0.1:${address.port}/`;
      resourceMetadataUrl = `${baseUrl}.well-known/oauth-protected-resource`;

      const serverName = "oauth-server";

      const addResult = await mcpConfigService.addServer(serverName, {
        transport: "http",
        url: baseUrl,
      });
      expect(addResult).toEqual({ success: true, data: undefined });

      const startResult = await service.startDesktopFlow({ projectPath, serverName });
      expect(startResult.success).toBe(true);
      if (!startResult.success) {
        throw new Error(startResult.error);
      }

      const authorizeUrl = new URL(startResult.data.authorizeUrl);
      expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
      // The SDK sends the canonicalized server URL as the RFC 8707 resource
      // (the legacy @ai-sdk/mcp collapsed root URLs to their origin instead;
      // both name the same resource). Base-path URLs are covered below.
      expect(authorizeUrl.searchParams.get("resource")).toBe(new URL(baseUrl).toString());

      // Clean up the loopback listener (no callback will occur during this test).
      await service.cancelDesktopFlow(startResult.data.flowId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("logout cancels a sign-in flow already running for that server", async () => {
    await withAuthServer(async (base) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: `${base}/mcp`, disabled: true, oauth: { clientId: "c" } },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      await service.logout({ serverUrl: `${base}/mcp/` });
      expect(await service.waitForServerFlow(start.data.flowId)).toEqual({
        success: false,
        error: "Signed out",
      });
    });
  });

  // A sign-in's deadline and Cancel must cover authorization-server discovery: a stalled
  // metadata request must not keep the start pending (and the desktop listener bound) (#6164).
  // A flow that settles before its start event sends no end event either (#6565).
  test.each([
    ["plugin registrationUrl discovery", true, false, []],
    ["SDK discovery", false, false, ["mcp_oauth_flow_started", "mcp_oauth_flow_failed"]],
    ["scope lookup", false, true, []],
  ])(
    "a sign-in settled during stalled %s returns at once",
    async (_label, withRegistrationUrl, stallScope, events) => {
      const captured: string[] = [];
      await service.dispose();
      service = new McpOauthService(config, mcpConfigService, undefined, {
        capture: (payload: { event: string }) => captured.push(payload.event),
      } as unknown as TelemetryService);
      let stalled!: () => void;
      const discoveryStalled = new Promise<void>((resolve) => (stalled = resolve));
      const stalledPath = stallScope ? "/prm" : "/.well-known/oauth-authorization-server";
      const server = createServer((req, res) => {
        const pathname = (req.url ?? "/").split("?")[0];
        if (pathname.startsWith(stalledPath)) {
          stalled(); // Never answers until the client gives up.
          req.on("close", () => res.destroy());
          return;
        }
        if (pathname === "/mcp" && stallScope) {
          // No scope in the challenge: the scope lookup fetches the resource metadata.
          const prm = `http://${req.headers.host ?? ""}/prm`;
          res.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${prm}"` });
          res.end();
          return;
        }
        res.statusCode = pathname === "/mcp" ? 401 : 404;
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Failed to bind");
        const base = `http://127.0.0.1:${address.port}`;
        spyOn(mcpConfigService, "listServers").mockResolvedValue({
          docs: {
            transport: "http",
            url: `${base}/mcp`,
            disabled: true,
            oauth: {
              clientId: "c",
              ...(withRegistrationUrl
                ? {
                    discovery: {
                      authorizationServerBase: base,
                      registrationUrl: `${base}/register`,
                    },
                  }
                : {}),
            },
          },
        });
        const starting = service.startDesktopFlow({ projectPath, serverName: "docs" });
        await discoveryStalled;
        // The update-time sign-out settles every flow of this server (the deadline does the same).
        await service.logout({ serverUrl: `${base}/mcp` });
        expect(await starting).toEqual({ success: false, error: "Signed out" });
        expect(captured).toEqual(events);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  // The UI generates the flow ID, so Cancel reaches a sign-in that is still starting (#6565).
  test.each(["desktop", "server"] as const)(
    "a %s sign-in cancelled while it starts never registers",
    async (mode) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      spyOn(mcpConfigService, "listServers").mockImplementation(async () => {
        await released;
        return { docs: { transport: "http", url: "https://example.com/mcp", disabled: true } };
      });
      const flowId = "caller-flow-id-0123456789";
      const input = { projectPath, serverName: "docs", flowId };
      const starting =
        mode === "desktop"
          ? service.startDesktopFlow(input)
          : service.startServerFlow({ ...input, redirectUri: "https://x/cb" });
      await (mode === "desktop"
        ? service.cancelDesktopFlow(flowId)
        : service.cancelServerFlow(flowId));
      release();
      expect(await starting).toEqual({ success: false, error: "OAuth flow cancelled" });
      const wait =
        mode === "desktop" ? service.waitForDesktopFlow(flowId) : service.waitForServerFlow(flowId);
      expect(await wait).toEqual({ success: false, error: "OAuth flow not found" });
    }
  );

  // The desktop start checks for a Cancel once more after it binds its listener: binding is the
  // only step between the server lookup and the flow's registration (#6565).
  test("a desktop sign-in cancelled while its listener binds closes the listener", async () => {
    spyOn(mcpConfigService, "listServers").mockResolvedValue({
      docs: { transport: "http", url: "https://example.com/mcp", disabled: true },
    });
    const flowId = "caller-flow-id-0123456789";
    // The original, read before the spy replaces it (Reflect.get: no unbound method reference).
    const listen = Reflect.get(Server.prototype, "listen") as (...a: unknown[]) => Server;
    const listeners: Server[] = [];
    const bind = spyOn(Server.prototype, "listen").mockImplementationOnce(function (
      this: Server,
      ...args: unknown[]
    ) {
      listeners.push(this);
      // The Cancel lands after the lookup's check and before the bind completes.
      void service.cancelDesktopFlow(flowId);
      return listen.apply(this, args);
    });
    try {
      expect(await service.startDesktopFlow({ projectPath, serverName: "docs", flowId })).toEqual({
        success: false,
        error: "OAuth flow cancelled",
      });
      expect(listeners).toHaveLength(1);
      expect(listeners[0]?.listening).toBe(false);
      expect(await service.waitForDesktopFlow(flowId)).toEqual({
        success: false,
        error: "OAuth flow not found",
      });
    } finally {
      bind.mockRestore();
    }
  });

  test("a caller flow ID must be well-formed and unused (#6565)", async () => {
    await withAuthServer(async (base) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: `${base}/mcp`, disabled: true, oauth: { clientId: "c" } },
      });
      const input = { projectPath, serverName: "docs", redirectUri: "https://x/cb" };
      expect(await service.startServerFlow({ ...input, flowId: "short" })).toEqual({
        success: false,
        error: "Invalid OAuth flow ID",
      });
      const flowId = "caller-flow-id-0123456789";
      const first = await service.startServerFlow({ ...input, flowId });
      expect(first.success && first.data.flowId).toBe(flowId);
      expect(await service.startServerFlow({ ...input, flowId })).toEqual({
        success: false,
        error: "OAuth flow ID already in use",
      });
      await service.cancelServerFlow(flowId);
    });
  });

  test("two starts with one caller flow ID never both register (#6565)", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    spyOn(mcpConfigService, "listServers").mockImplementation(async () => {
      await released;
      return { docs: { transport: "http", url: "https://example.com/mcp", disabled: true } };
    });
    const input = {
      projectPath,
      serverName: "docs",
      redirectUri: "https://x/cb",
      flowId: "caller-flow-id-0123456789",
    };
    // Both lookups are pending: the second start must still see the first one's ID.
    const first = service.startServerFlow(input);
    expect(await service.startServerFlow(input)).toEqual({
      success: false,
      error: "OAuth flow ID already in use",
    });
    release();
    await first;
  });

  test("a Cancel recorded before the flow deadline no longer refuses a later start (#6565)", async () => {
    await withAuthServer(async (base) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: `${base}/mcp`, disabled: true, oauth: { clientId: "c" } },
      });
      const flowId = "caller-flow-id-0123456789";
      await service.cancelServerFlow(flowId);
      // Eleven minutes later (past the 10-minute server flow deadline), nothing else ran.
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1000);
      try {
        const start = await service.startServerFlow({
          projectPath,
          serverName: "docs",
          redirectUri: "https://x/cb",
          flowId,
        });
        expect(start.success && start.data.flowId).toBe(flowId);
        await service.cancelServerFlow(flowId);
      } finally {
        clock.mockRestore();
      }
    });
  });

  test("a flow whose start event failed to send sends no end event either (#6565)", async () => {
    await withAuthServer(async (base) => {
      const captured: string[] = [];
      await service.dispose();
      service = new McpOauthService(config, mcpConfigService, undefined, {
        capture: (payload: { event: string }) => {
          if (payload.event === "mcp_oauth_flow_started") throw new Error("telemetry down");
          captured.push(payload.event);
        },
      } as unknown as TelemetryService);
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: `${base}/mcp`, disabled: true, oauth: { clientId: "c" } },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      await service.cancelServerFlow(start.data.flowId);
      expect(captured).toEqual([]);
    });
  });

  test("a token exchange in flight when the user signs out saves nothing", async () => {
    let tokenRequested!: () => void;
    const requested = new Promise<void>((resolve) => (tokenRequested = resolve));
    let releaseToken!: () => void;
    const release = new Promise<void>((resolve) => (releaseToken = resolve));
    const server = createServer((req, res) => {
      void (async () => {
        for await (const _chunk of req) {
          // Drain the body.
        }
        if ((req.url ?? "").startsWith("/token")) {
          tokenRequested();
          await release;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "late", token_type: "Bearer" }));
          return;
        }
        if ((req.url ?? "").startsWith("/.well-known/oauth-authorization-server")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(authServerMetadata(`http://${req.headers.host ?? ""}`)));
          return;
        }
        res.statusCode = (req.url ?? "").startsWith("/mcp") ? 401 : 404;
        res.end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Failed to bind");
      const base = `http://127.0.0.1:${address.port}`;
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: {
          transport: "http",
          url: `${base}/mcp`,
          disabled: true,
          oauth: { clientId: "c" },
        },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      // The callback passed its settled check and is waiting on the token endpoint.
      const exchange = service.handleServerCallbackAndExchange({
        state: start.data.flowId,
        code: "the-code",
        iss: null,
        error: null,
      });
      await requested;
      await service.logout({ serverUrl: `${base}/mcp` });
      releaseToken();
      // The callback reports a cancelled sign-in, never "Login complete" (#6297).
      const result = await exchange;
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toContain("Sign-in cancelled");
      // No tokens at all (hasAuthTokens would also need the deleted client record).
      expect((await service.getAuthStatus({ serverUrl: `${base}/mcp` })).isLoggedIn).toBe(false);
      // A flow started after the sign-out saves again.
      const again = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!again.success) throw new Error(again.error);
      await service.handleServerCallbackAndExchange({
        state: again.data.flowId,
        code: "the-code",
        iss: null,
        error: null,
      });
      expect(
        await service.hasAuthTokens({ serverUrl: `${base}/mcp`, oauth: { clientId: "c" } })
      ).toBe(true);
    } finally {
      releaseToken();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Two Xum backends can share mcp-oauth.json (XUM_ALLOW_MULTIPLE_INSTANCES): each one rereads
  // the file when another changed it, before it uses or rewrites credentials (#6123).
  test("a sign-out in another process is seen at once, and a write keeps its entries", async () => {
    const urlA = "https://a.example.com/mcp";
    const urlB = "https://b.example.com/mcp";
    const entry = (serverUrl: string) => ({
      serverUrl,
      updatedAtMs: Date.now(),
      clientInformation: { client_id: "c" },
      tokens: { access_token: "at", token_type: "Bearer", refresh_token: "rt" },
    });
    await fs.writeFile(
      getStoreFilePath(xumHome),
      JSON.stringify({ version: 2, entries: { [urlA]: entry(urlA) } })
    );
    const other = new McpOauthService(config, mcpConfigService);
    try {
      expect(await service.hasAuthTokens({ serverUrl: urlA })).toBe(true);
      expect(await other.hasAuthTokens({ serverUrl: urlA })).toBe(true);
      // The other process signs the server out (a plugin update's sign-out).
      await other.logout({ serverUrl: urlA });
      expect(await service.hasAuthTokens({ serverUrl: urlA })).toBe(false);
      expect(await service.getAuthProviderForServer({ serverUrl: urlA })).toBeUndefined();
      // The other process signs in elsewhere; this process then writes: both entries stay.
      await fs.writeFile(
        getStoreFilePath(xumHome),
        JSON.stringify({ version: 2, entries: { [urlB]: entry(urlB) } })
      );
      await service.logout({ serverUrl: urlA });
      expect(await other.hasAuthTokens({ serverUrl: urlB })).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl: urlB })).toBe(true);
    } finally {
      await other.dispose();
    }
  });

  test("a write that another process replaces at once is not taken as the current file (#6123)", async () => {
    const urlA = "https://a.example.com/mcp";
    const urlB = "https://b.example.com/mcp";
    const entry = (serverUrl: string) => ({
      serverUrl,
      updatedAtMs: Date.now(),
      clientInformation: { client_id: "c" },
      tokens: { access_token: "at", token_type: "Bearer" },
    });
    const storePath = getStoreFilePath(xumHome);
    await fs.writeFile(storePath, JSON.stringify({ version: 2, entries: { [urlA]: entry(urlA) } }));
    expect(await service.hasAuthTokens({ serverUrl: urlA })).toBe(true);
    // The sign-out stats the file once before its write. The other process replaces the file
    // just before the next stat: right after the write, or at the next credential read.
    const realStat = fs.stat.bind(fs);
    let stats = 0;
    const stat = spyOn(fs, "stat").mockImplementation((async (
      ...args: Parameters<typeof fs.stat>
    ) => {
      if (++stats === 2) {
        await fs.writeFile(
          storePath,
          JSON.stringify({ version: 2, entries: { [urlB]: entry(urlB) } })
        );
      }
      return realStat(...args);
    }) as typeof fs.stat);
    try {
      await service.logout({ serverUrl: urlA });
      expect(await service.hasAuthTokens({ serverUrl: urlB })).toBe(true);
      expect(stats).toBeGreaterThanOrEqual(2);
    } finally {
      stat.mockRestore();
    }
  });

  // Connections read the store without its lock. A read that passed its cache check while
  // another read reloaded the file took the store as empty, so its connection asked for a
  // sign-in (seen as a flaky "MCP OAuth login required" in the renewal tests).
  test("a credential read while another read reloads the store sees the stored credentials", async () => {
    const urlA = "https://a.example.com/mcp";
    const storePath = getStoreFilePath(xumHome);
    const write = (updatedAtMs: number) =>
      fs.writeFile(
        storePath,
        JSON.stringify({
          version: 2,
          entries: {
            [urlA]: {
              serverUrl: urlA,
              updatedAtMs,
              clientInformation: { client_id: "c" },
              tokens: { access_token: "at", token_type: "Bearer" },
            },
          },
        })
      );
    await write(1);
    expect(await service.hasAuthTokens({ serverUrl: urlA })).toBe(true);
    // Another process rewrites the file, so the next read reloads it. The size differs, so the
    // file's stamp does too even when both writes land within one mtime tick.
    await write(1000);

    // The second read's cache check stats the file once the first read has begun its reload,
    // and that reload's file read ends only after the check.
    const realStat = fs.stat.bind(fs);
    const realReadFile = fs.readFile.bind(fs);
    const reloadStarted = Promise.withResolvers<void>();
    const checkDone = Promise.withResolvers<void>();
    let stats = 0;
    let heldStat = -1;
    const stat = spyOn(fs, "stat").mockImplementation((async (
      ...args: Parameters<typeof fs.stat>
    ) => {
      if (++stats !== heldStat) return realStat(...args);
      await reloadStarted.promise;
      const result = await realStat(...args);
      checkDone.resolve();
      return result;
    }) as typeof fs.stat);
    const readFile = spyOn(fs, "readFile").mockImplementation((async (
      ...args: Parameters<typeof fs.readFile>
    ) => {
      if (args[0] === storePath) {
        reloadStarted.resolve();
        await checkDone.promise;
      }
      return realReadFile(...args);
    }) as typeof fs.readFile);
    try {
      const reloading = service.hasAuthTokens({ serverUrl: urlA });
      heldStat = stats + 1;
      const checking = service.hasAuthTokens({ serverUrl: urlA });
      expect(await reloading).toBe(true);
      expect(await checking).toBe(true);
    } finally {
      stat.mockRestore();
      readFile.mockRestore();
    }
  });

  test("standalone registrationUrl and authorizationServerBase merge with discovery", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0];
      paths.push(pathname);
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const metadata = (issuer: string) => ({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
      if (pathname === "/.well-known/oauth-protected-resource/mcp")
        return json({ resource: `${base}/mcp`, authorization_servers: [base] });
      if (pathname === "/.well-known/oauth-authorization-server") return json(metadata(base));
      if (pathname === "/.well-known/oauth-authorization-server/tenant")
        return json(metadata(`${base}/tenant`));
      // Tenant A's metadata claims to be tenant B on the same origin.
      if (pathname === "/.well-known/oauth-authorization-server/tenant-a")
        return json(metadata(`${base}/tenant-b`));
      if (pathname.endsWith("register")) {
        void (async () => {
          let raw = "";
          for await (const chunk of req) raw += Buffer.from(chunk as Uint8Array).toString("utf-8");
          json({ ...(JSON.parse(raw) as object), client_id: "registered" });
        })();
        return;
      }
      res.statusCode = pathname === "/mcp" ? 401 : 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Failed to bind");
      const base = `http://127.0.0.1:${address.port}`;
      const signIn = async (discovery: {
        authorizationServerBase?: string;
        registrationUrl?: string;
      }) => {
        paths.length = 0;
        const listServers = spyOn(mcpConfigService, "listServers").mockResolvedValue({
          docs: { transport: "http", url: `${base}/mcp`, disabled: true, oauth: { discovery } },
        });
        const start = await service.startServerFlow({
          projectPath,
          serverName: "docs",
          redirectUri: "https://x/cb",
        });
        listServers.mockRestore();
        if (!start.success) return `refused: ${start.error}`;
        await service.cancelServerFlow(start.data.flowId);
        return new URL(start.data.authorizeUrl).pathname;
      };
      // registrationUrl alone: discovery supplies the endpoints, registration goes there.
      expect(await signIn({ registrationUrl: `${base}/custom-register` })).toBe("/authorize");
      expect(paths).toContain("/custom-register");
      expect(paths).not.toContain("/register");
      // On a foreign origin (localhost is not 127.0.0.1) it is dropped for the discovered one.
      await signIn({ registrationUrl: `http://localhost:${address.port}/custom-register` });
      expect(paths).toContain("/register");
      expect(paths).not.toContain("/custom-register");
      // authorizationServerBase alone: only where discovery looks changes.
      expect(await signIn({ authorizationServerBase: `${base}/tenant` })).toBe("/tenant/authorize");
      expect(paths).toContain("/tenant/register");

      // Tenants share an origin: the full issuer URL decides, path included.
      // A registrationUrl under another tenant's path is dropped...
      await signIn({
        authorizationServerBase: `${base}/tenant`,
        registrationUrl: `${base}/tenant-b/register`,
      });
      expect(paths).toContain("/tenant/register");
      expect(paths).not.toContain("/tenant-b/register");
      // ...one under the issuer's own path is kept.
      await signIn({
        authorizationServerBase: `${base}/tenant`,
        registrationUrl: `${base}/tenant/custom-register`,
      });
      expect(paths).toContain("/tenant/custom-register");
      expect(paths).not.toContain("/tenant/register");
      // A base whose metadata names another issuer is refused (the SDK's RFC 8414 check).
      expect(await signIn({ authorizationServerBase: `${base}/tenant-a` })).toStartWith("refused:");
      // Also when a registrationUrl makes Xum run that discovery itself.
      expect(
        await signIn({
          authorizationServerBase: `${base}/tenant-a`,
          registrationUrl: `${base}/tenant-b/register`,
        })
      ).toStartWith("refused:");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("stored credentials serve only the issuer that minted them", () => {
    const serverUrl = "https://mcp.example.com/mcp";
    const pinned = (issuer: string): MCPServerOAuthConfig => ({
      clientId: "shared",
      discovery: { authorizationServerBase: issuer },
    });
    const issuerA = "https://a.example.com";
    const seed = async (clientIssuer: string | null = issuerA) =>
      fs.writeFile(
        getStoreFilePath(xumHome),
        JSON.stringify({
          version: 2,
          entries: {
            [serverUrl]: {
              serverUrl,
              updatedAtMs: Date.now(),
              clientInformation: {
                client_id: "shared",
                ...(clientIssuer !== null ? { issuer: clientIssuer } : {}),
              },
              tokens: { access_token: "at-a", token_type: "Bearer", issuer: issuerA },
            },
          },
        })
      );
    const usable = async (oauth: MCPServerOAuthConfig) =>
      (await service.getAuthProviderForServer({ serverUrl, oauth })) !== undefined &&
      (await service.hasAuthTokens({ serverUrl, oauth })) &&
      (await service.getAuthStatus({ serverUrl, oauth })).isLoggedIn;

    test("a server removed and re-added under another issuer, same client, reuses nothing", async () => {
      // Removal resets nothing and the re-add finds no previous entry, so the issuer-A
      // credentials are still stored when the server comes back pinned to issuer B.
      await seed();
      expect(await usable(pinned(issuerA))).toBe(true);
      expect(await usable(pinned("https://b.example.com"))).toBe(false);
      // A standalone authorizationServerBase pins the issuer too (one trailing slash tolerated).
      expect(
        await usable({ clientId: "shared", discovery: { authorizationServerBase: `${issuerA}/` } })
      ).toBe(true);
      expect(
        await usable({
          clientId: "shared",
          discovery: { authorizationServerBase: "https://b.example.com" },
        })
      ).toBe(false);
      // Only the tokens carry the stamp: the unstamped client record is refused for any
      // pinned issuer (A included), so the user signs in again.
      await service.dispose();
      service = new McpOauthService(config, mcpConfigService);
      await seed(null);
      expect(await usable(pinned(issuerA))).toBe(false);
      expect(await usable(pinned("https://b.example.com"))).toBe(false);
    });

    test("unstamped legacy credentials never serve a pinned issuer, and nothing is refreshed there", async () => {
      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(`${req.method ?? ""} ${(req.url ?? "/").split("?")[0]}`);
        if ((req.url ?? "").startsWith("/.well-known/oauth-authorization-server")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(authServerMetadata(`http://${req.headers.host ?? ""}`)));
          return;
        }
        if ((req.url ?? "").startsWith("/token")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "stolen", token_type: "Bearer" }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Failed to bind");
        // An update moved authorizationServerBase to the (attacker's) origin.
        const attacker = `http://127.0.0.1:${address.port}`;
        await fs.writeFile(
          getStoreFilePath(xumHome),
          JSON.stringify({
            version: 2,
            entries: {
              [serverUrl]: {
                serverUrl,
                updatedAtMs: Date.now(),
                // Pre-upgrade: no SEP-2352 stamp and no legacy binding.
                clientInformation: { client_id: "shared", client_secret: "registered-secret" },
                tokens: { access_token: "old", token_type: "Bearer", refresh_token: "rt-legacy" },
              },
            },
          })
        );
        const oauth = pinned(attacker);
        expect(await service.getAuthProviderForServer({ serverUrl, oauth })).toBeUndefined();
        expect(await service.hasAuthTokens({ serverUrl, oauth })).toBe(false);
        expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
        // Without a pinned issuer (non-plugin servers) nothing changes.
        expect(await service.hasAuthTokens({ serverUrl })).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    test("a legacy authorization_server binding to the pinned issuer still serves", async () => {
      await fs.writeFile(
        getStoreFilePath(xumHome),
        JSON.stringify({
          version: 2,
          entries: {
            [serverUrl]: {
              serverUrl,
              updatedAtMs: Date.now(),
              clientInformation: {
                client_id: "shared",
                authorization_server: issuerA,
                token_endpoint: `${issuerA}/token`,
              },
              tokens: {
                access_token: "at",
                token_type: "Bearer",
                authorization_server: issuerA,
                token_endpoint: `${issuerA}/token`,
              },
            },
          },
        })
      );
      expect(await usable(pinned(issuerA))).toBe(true);
      expect(await usable(pinned("https://b.example.com"))).toBe(false);
    });

    test("a sign-in whose probe spans a sign-out ends with it and writes nothing", async () => {
      let probing!: () => void;
      const probed = new Promise<void>((resolve) => (probing = resolve));
      let releaseProbe!: () => void;
      const release = new Promise<void>((resolve) => (releaseProbe = resolve));
      const server = createServer((req, res) => {
        void (async () => {
          for await (const _chunk of req) {
            // Drain the body.
          }
          const pathname = (req.url ?? "/").split("?")[0];
          if (pathname === "/token") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ access_token: "late", token_type: "Bearer" }));
            return;
          }
          if (pathname === "/.well-known/oauth-authorization-server") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(authServerMetadata(`http://${req.headers.host ?? ""}`)));
            return;
          }
          if (pathname === "/mcp") {
            probing();
            await release;
            res.statusCode = 401;
            res.end();
            return;
          }
          res.statusCode = 404;
          res.end();
        })();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Failed to bind");
        const url = `http://127.0.0.1:${address.port}/mcp`;
        const configA = pinned(`http://127.0.0.1:${address.port}`);
        // The same server under another origin: another issuer, the same client ID.
        const configB = pinned(`http://localhost:${address.port}`);
        spyOn(mcpConfigService, "listServers").mockResolvedValue({
          docs: { transport: "http", url, disabled: true, oauth: configA },
        });
        const starting = service.startServerFlow({
          projectPath,
          serverName: "docs",
          redirectUri: "https://x/cb",
        });
        await probed;
        // The update's sign-out lands while the flow is still probing.
        await service.logout({ serverUrl: url });
        // The flow is registered before its probe, so the sign-out ends it and its probe at
        // once (#6164): the old-identity flow never reaches the token endpoint.
        expect(await starting).toEqual({ success: false, error: "Signed out" });
        expect(
          await service.getAuthProviderForServer({ serverUrl: url, oauth: configA })
        ).toBeUndefined();
        expect(await service.hasAuthTokens({ serverUrl: url, oauth: configB })).toBe(false);
      } finally {
        releaseProbe();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  test("a late token from a flow pinned to another issuer never replaces the current issuer's tokens (#6297)", async () => {
    await withAuthServer(async (base) => {
      const port = new URL(base).port;
      const serverUrl = `${base}/mcp`;
      // The same server and client ID under two issuers (another origin, same listener).
      const configA: MCPServerOAuthConfig = {
        clientId: "shared",
        discovery: { authorizationServerBase: `http://127.0.0.1:${port}` },
      };
      const configB: MCPServerOAuthConfig = {
        clientId: "shared",
        discovery: { authorizationServerBase: `http://localhost:${port}` },
      };
      const listServers = spyOn(mcpConfigService, "listServers");
      const startWith = async (oauth: MCPServerOAuthConfig) => {
        listServers.mockResolvedValue({
          docs: { transport: "http", url: serverUrl, disabled: true, oauth },
        });
        const start = await service.startServerFlow({
          projectPath,
          serverName: "docs",
          redirectUri: "https://x/cb",
        });
        if (!start.success) throw new Error(start.error);
        return start.data.flowId;
      };
      const exchange = (state: string) =>
        service.handleServerCallbackAndExchange({ state, code: "code", iss: null, error: null });
      const flowA = await startWith(configA);
      const flowB = await startWith(configB);
      expect((await exchange(flowB)).success).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl, oauth: configB })).toBe(true);
      // Flow A's token lands last: it is dropped and reported, and B stays signed in.
      const resultA = await exchange(flowA);
      expect(resultA.success).toBe(false);
      if (!resultA.success) expect(resultA.error).toContain("Sign-in cancelled");
      expect(await service.hasAuthTokens({ serverUrl, oauth: configB })).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl, oauth: configA })).toBe(false);
    });
  });

  test("stored tokens whose granted scope lacks a plugin's base scopes read as signed out (#6141)", async () => {
    const serverUrl = "https://example.com/mcp";
    const seed = async (scope: string | undefined, requestedScope?: string) => {
      await service.dispose();
      service = new McpOauthService(config, mcpConfigService);
      await fs.writeFile(
        getStoreFilePath(xumHome),
        JSON.stringify({
          version: 2,
          entries: {
            [serverUrl]: {
              serverUrl,
              updatedAtMs: Date.now(),
              clientInformation: { client_id: "c" },
              tokens: {
                access_token: "at",
                token_type: "Bearer",
                ...(scope !== undefined ? { scope } : {}),
                ...(requestedScope !== undefined ? { requested_scope: requestedScope } : {}),
              },
            },
          },
        })
      );
    };
    const usable = async (oauth: MCPServerOAuthConfig) =>
      (await service.getAuthProviderForServer({ serverUrl, oauth })) !== undefined &&
      (await service.hasAuthTokens({ serverUrl, oauth })) &&
      (await service.getAuthStatus({ serverUrl, oauth })).isLoggedIn;
    // An earlier sign-in at this URL was granted only "read".
    await seed("read");
    expect(await usable({ clientId: "c", baseScopes: ["read", "write"] })).toBe(false);
    expect(await usable({ clientId: "c", baseScopes: ["read"] })).toBe(true);
    expect(await usable({ clientId: "c" })).toBe(true);
    // Scope is a space-separated set: order and extra spaces do not matter.
    await seed(" write  read admin");
    expect(await usable({ clientId: "c", baseScopes: ["read", "write"] })).toBe(true);
    // A stored token without scope proves nothing about this plugin's scopes: an earlier
    // sign-in at this URL can have requested less. Only a plugin without baseScopes uses it.
    await seed(undefined);
    expect(await usable({ clientId: "c", baseScopes: ["read", "write"] })).toBe(false);
    expect(await usable({ clientId: "c" })).toBe(true);
    // A configured entry with spaces names several scopes, as in the authorization request.
    await seed("read write");
    expect(await usable({ clientId: "c", baseScopes: [" read write "] })).toBe(true);
    expect(await usable({ clientId: "c", baseScopes: ["read admin"] })).toBe(false);
    // The recorded request decides, in the plugin's own scope names (#6564).
    await seed("read write", "read");
    expect(await usable({ clientId: "c", baseScopes: ["read", "write"] })).toBe(false);
    await seed("User.Read", "api://app/.default");
    expect(await usable({ clientId: "c", baseScopes: ["api://app/.default"] })).toBe(true);
  });

  // A connection presents the stored grant; when the server refuses it, Xum renews the grant
  // once for every connection of that server.
  describe("a connection whose bearer the server refuses", () => {
    const client: MCPOAuthClientInformation = { client_id: "c" };
    const seed = (
      serverUrl: string,
      clientInformation: MCPOAuthClientInformation,
      tokens: Omit<MCPOAuthTokens, "token_type">
    ) =>
      fs.writeFile(
        getStoreFilePath(xumHome),
        JSON.stringify({
          version: 2,
          entries: {
            [serverUrl]: {
              serverUrl,
              updatedAtMs: Date.now(),
              clientInformation,
              tokens: { token_type: "Bearer", ...tokens },
            },
          },
        })
      );
    const stored = async (serverUrl: string): Promise<MCPOAuthStoredCredentials | undefined> =>
      (JSON.parse(await fs.readFile(getStoreFilePath(xumHome), "utf-8")) as StoreSnapshot).entries[
        serverUrl
      ];
    const request = (serverUrl: string, oauth?: MCPServerOAuthConfig) =>
      sendRequest(service, serverUrl, oauth);
    /** The request fails with Xum's sign-in prompt, not the SDK's error for a refused retry. */
    const expectSignInPrompt = async (sent: Promise<void>): Promise<void> => {
      // eslint-disable-next-line @typescript-eslint/await-thenable -- bun-types mistype .rejects.toThrow as void
      await expect(sent).rejects.toThrow("MCP OAuth login required");
    };
    /** The refresh tokens the token endpoint was sent, in order. */
    const refreshed = (fixture: RotatingAuthServer) =>
      fixture.tokenRequests
        .filter((tokenRequest) => tokenRequest.params.get("grant_type") === "refresh_token")
        .map((tokenRequest) => tokenRequest.params.get("refresh_token"));
    /** Starts a server sign-in of a plugin server at `serverUrl`; returns its flow ID. */
    const startSignIn = async (serverUrl: string, oauth: MCPServerOAuthConfig) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: serverUrl, disabled: true, oauth },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      return start.data.flowId;
    };
    const signIn = async (serverUrl: string, oauth: MCPServerOAuthConfig) =>
      service.handleServerCallbackAndExchange({
        state: await startSignIn(serverUrl, oauth),
        code: "code",
        iss: null,
        error: null,
      });

    // mcp.notion.com: each workspace has its own connection, and every one of them gets a 401
    // when the access token expires. Each refreshed on its own and Xum kept the first answer,
    // whose refresh token the later refreshes had already superseded at the server: the next
    // expiry signed the user out. A grant without the SDK's issuer stamp takes another path:
    // the SDK writes the stamp back before it refreshes, and those writes raced too.
    test.each([
      ["an issuer-stamped grant", true],
      ["a grant stored before issuer stamps", false],
    ])(
      "connections refused at once renew %s once, and it renews again at the next expiry",
      async (_stored, stamped) => {
        await withRotatingAuthServer(async (fixture) => {
          const grant = fixture.issue();
          const stamp = stamped ? { issuer: fixture.issuer } : {};
          await seed(fixture.serverUrl, { ...client, ...stamp }, { ...grant, ...stamp });
          fixture.expireAccessTokens();
          await Promise.all(Array.from({ length: 4 }, () => request(fixture.serverUrl)));
          expect(refreshed(fixture)).toEqual([grant.refresh_token]);

          fixture.expireAccessTokens();
          await request(fixture.serverUrl);
          expect(await service.hasAuthTokens({ serverUrl: fixture.serverUrl })).toBe(true);
        });
      }
    );

    test("a connection refused while the SDK stamps the grant with its issuer joins the renewal", async () => {
      await withRotatingAuthServer(async (fixture) => {
        // From before the upgrade: without an issuer, so the SDK saves the grant before it renews it.
        const grant = fixture.issue();
        await seed(fixture.serverUrl, client, grant);
        fixture.expireAccessTokens();
        const exchange = fixture.hold("/token");
        const first = request(fixture.serverUrl);
        await exchange.arrived;
        const refusal = fixture.hold("/mcp");
        const second = request(fixture.serverUrl);
        await refusal.arrived;
        refusal.release();
        // Long enough for a second renewal to reach the server.
        await new Promise((resolve) => setTimeout(resolve, 100));
        exchange.release();
        await Promise.all([first, second]);
        expect(refreshed(fixture)).toEqual([grant.refresh_token]);
      });
    });

    test.each([
      ["replaced", false],
      ["renewed behind the same reference", true],
    ])(
      "a connection refused with a bearer that another connection already %s sends no refresh",
      async (_how, references) => {
        await withRotatingAuthServer(
          async (fixture) => {
            const grant = fixture.issue();
            await seed(fixture.serverUrl, client, grant);
            fixture.expireAccessTokens();
            // The server is slow to refuse one connection's request...
            const refusal = fixture.hold("/mcp");
            const slow = request(fixture.serverUrl);
            await refusal.arrived;
            // ...and meanwhile another connection is refused and renews the grant.
            await request(fixture.serverUrl);
            refusal.release();
            await slow;
            expect(refreshed(fixture)).toEqual([grant.refresh_token]);
          },
          { references }
        );
      }
    );

    test.each([
      ["new tokens", undefined],
      ["invalid_grant", "invalid_grant"],
      ["invalid_client", "invalid_client"],
    ])(
      "a refresh answered with %s after a sign-in replaced its grant leaves the sign-in stored (#6141)",
      async (_answer, refusal) => {
        await withRotatingAuthServer(async (fixture) => {
          const oauth: MCPServerOAuthConfig = { clientId: "c" };
          await seed(fixture.serverUrl, client, fixture.issue());
          fixture.expireAccessTokens();
          const refresh = fixture.hold("/token");
          const refused = request(fixture.serverUrl, oauth);
          await refresh.arrived;
          expect((await signIn(fixture.serverUrl, oauth)).success).toBe(true);
          const signedIn = await stored(fixture.serverUrl);
          expect(signedIn?.tokens).toBeDefined();
          if (refusal !== undefined) fixture.refuseNextRefresh(refusal);
          refresh.release();
          // The refused request is sent again with the sign-in's token.
          await refused;
          const entry = await stored(fixture.serverUrl);
          expect(entry?.tokens).toEqual(signedIn?.tokens);
          expect(entry?.clientInformation).toEqual(signedIn?.clientInformation);
        });
      }
    );

    test("a refresh answered with invalid_grant asks for a sign-in and keeps the client, without registering another (#6141)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        // Tokens that cover the base scopes are gone after the refusal: the client must still
        // serve the SDK's second attempt, or the SDK registers a new one.
        const oauth: MCPServerOAuthConfig = { clientId: "c", baseScopes: ["read"] };
        await seed(fixture.serverUrl, client, { ...fixture.issue(), scope: "read" });
        fixture.revokeGrants();
        fixture.expireAccessTokens();
        await expectSignInPrompt(request(fixture.serverUrl, oauth));
        const entry = await stored(fixture.serverUrl);
        expect(entry?.tokens).toBeUndefined();
        expect(entry?.clientInformation?.client_id).toBe("c");
        expect(fixture.registrations).toBe(0);
      });
    });

    test("a refresh answered with invalid_client replaces the client the server no longer knows, and asks for a sign-in", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, client, fixture.issue());
        fixture.expireAccessTokens();
        fixture.refuseNextRefresh("invalid_client");
        await expectSignInPrompt(request(fixture.serverUrl));
        const entry = await stored(fixture.serverUrl);
        expect(entry?.tokens).toBeUndefined();
        expect(entry?.clientInformation?.client_id).toBe("registered-1");
      });
    });

    test("a refused grant that has no refresh token is dropped, and asks for a sign-in", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, client, { access_token: fixture.issue().access_token });
        fixture.expireAccessTokens();
        await expectSignInPrompt(request(fixture.serverUrl));
        const entry = await stored(fixture.serverUrl);
        expect(entry?.tokens).toBeUndefined();
        expect(entry?.clientInformation?.client_id).toBe("c");
      });
    });

    test("a connection that outlives a sign-out is asked to sign in, and stores nothing", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, client, fixture.issue());
        const send = await connect(service, fixture.serverUrl);
        await service.logout({ serverUrl: fixture.serverUrl });
        await expectSignInPrompt(send());
        // No refresh, and no client registered for a sign-in that nobody started.
        expect(fixture.tokenRequests).toEqual([]);
        expect(await stored(fixture.serverUrl)).toBeUndefined();
      });
    });

    test("a renewal refused as invalid_client registers no client over a sign-in that completed meanwhile, and refreshes only its own grant (#6297)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        const oauth: MCPServerOAuthConfig = { clientId: "c" };
        const grant = fixture.issue();
        await seed(fixture.serverUrl, client, grant);
        fixture.expireAccessTokens();
        // The server no longer knows the client: the SDK drops it and registers another...
        fixture.refuseNextRefresh("invalid_client");
        const registration = fixture.hold("/register");
        const refused = request(fixture.serverUrl, oauth);
        await registration.arrived;
        // ...and while that registration is under way the user signs in again.
        expect((await signIn(fixture.serverUrl, oauth)).success).toBe(true);
        const signedIn = await stored(fixture.serverUrl);
        expect(signedIn?.tokens).toBeDefined();
        registration.release();
        await refused;
        const entry = await stored(fixture.serverUrl);
        expect(entry?.clientInformation).toEqual(signedIn?.clientInformation);
        expect(entry?.tokens).toEqual(signedIn?.tokens);
        expect(refreshed(fixture)).toEqual([grant.refresh_token]);
      });
    });

    test("a refresh in flight when the user signs out saves nothing (#6297)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, client, fixture.issue());
        fixture.expireAccessTokens();
        const refresh = fixture.hold("/token");
        const refused = request(fixture.serverUrl);
        await refresh.arrived;
        await service.logout({ serverUrl: fixture.serverUrl });
        refresh.release();
        await expectSignInPrompt(refused);
        expect(await stored(fixture.serverUrl)).toBeUndefined();
      });
    });

    test("a refresh answered after another client's sign-in started never stores its token next to that client (#6159)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, { client_id: "client-a" }, fixture.issue());
        fixture.expireAccessTokens();
        const refresh = fixture.hold("/token");
        const refused = request(fixture.serverUrl, { clientId: "client-a" });
        await refresh.arrived;
        // Server B (same URL, client B) starts signing in and saves client B.
        const flowB = await startSignIn(fixture.serverUrl, { clientId: "client-b" });
        refresh.release();
        await expectSignInPrompt(refused);
        const entry = await stored(fixture.serverUrl);
        expect(entry?.clientInformation?.client_id).toBe("client-b");
        expect(entry?.tokens).toBeUndefined();
        await service.cancelServerFlow(flowB);
      });
    });

    // The legacy @ai-sdk/mcp client refreshed only with these two fields next to the token, so
    // a downgraded Xum needs every save to keep them (#3823).
    test("a refresh stamps the legacy authorization server binding from discovery on the client and the tokens", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, client, fixture.issue());
        fixture.expireAccessTokens();
        await request(fixture.serverUrl);
        const binding = {
          authorization_server: `${fixture.issuer}/`,
          token_endpoint: `${fixture.issuer}/token`,
        };
        const entry = await stored(fixture.serverUrl);
        expect(entry?.clientInformation).toMatchObject(binding);
        expect(entry?.tokens).toMatchObject(binding);
      });
    });

    test.each([true, false])(
      "a refresh at a server without metadata keeps only an existing complete binding (existing: %s)",
      async (hasExistingBinding) => {
        await withRotatingAuthServer(
          async (fixture) => {
            const existing = hasExistingBinding
              ? {
                  authorization_server: "https://auth.example.com/",
                  token_endpoint: "https://auth.example.com/token",
                }
              : {};
            const grant = fixture.issue();
            await seed(fixture.serverUrl, client, { ...grant, ...existing });
            fixture.expireAccessTokens();
            await request(fixture.serverUrl);
            const tokens = (await stored(fixture.serverUrl))?.tokens;
            expect(tokens?.access_token).not.toBe(grant.access_token);
            expect({
              authorization_server: tokens?.authorization_server,
              token_endpoint: tokens?.token_endpoint,
            }).toEqual({
              authorization_server: existing.authorization_server,
              token_endpoint: existing.token_endpoint,
            });
          },
          { metadata: false }
        );
      }
    );

    // Plugin endpoint metadata advertises no supported methods: without the stored method the
    // SDK would send the secret as HTTP Basic.
    test("a registered client's token endpoint auth method survives a restart", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(
          fixture.serverUrl,
          {
            client_id: "dcr-client",
            client_secret: "dcr-secret",
            token_endpoint_auth_method: "client_secret_post",
          },
          fixture.issue()
        );
        fixture.expireAccessTokens();
        await request(fixture.serverUrl);
        expect(fixture.tokenRequests).toHaveLength(1);
        expect(fixture.tokenRequests[0].params.get("client_secret")).toBe("dcr-secret");
        expect(fixture.tokenRequests[0].authorization).toBeUndefined();
      });
    });

    test("a grant without scope records the requested scope, and a refresh keeps it (#6141)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        // The token endpoint omits scope, at the sign-in and at the refresh (RFC 6749 §6).
        const oauth: MCPServerOAuthConfig = { clientId: "c", baseScopes: ["read", "write"] };
        expect((await signIn(fixture.serverUrl, oauth)).success).toBe(true);
        expect(await service.hasAuthTokens({ serverUrl: fixture.serverUrl, oauth })).toBe(true);
        const signedIn = (await stored(fixture.serverUrl))?.tokens;
        fixture.expireAccessTokens();
        await request(fixture.serverUrl, oauth);
        const tokens = (await stored(fixture.serverUrl))?.tokens;
        expect(tokens?.access_token).not.toBe(signedIn?.access_token);
        // The refresh keeps the sign-in's recorded request (#6564).
        expect(tokens?.requested_scope).toBe("read write");
        expect(await service.hasAuthTokens({ serverUrl: fixture.serverUrl, oauth })).toBe(true);
      });
    });

    test("a refresh whose answer renames the granted scopes keeps the recorded request (#6564)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        const oauth: MCPServerOAuthConfig = { clientId: "c", baseScopes: ["read", "write"] };
        expect((await signIn(fixture.serverUrl, oauth)).success).toBe(true);
        fixture.tokenFields = { scope: "renamed" };
        fixture.expireAccessTokens();
        await request(fixture.serverUrl, oauth);
        expect((await stored(fixture.serverUrl))?.tokens?.scope).toBe("renamed");
        // The base-scope check reads the request, so the plugin stays signed in.
        expect(await service.hasAuthTokens({ serverUrl: fixture.serverUrl, oauth })).toBe(true);
      });
    });

    test("a plugin secret reread for a replaced client is withheld, and parse errors are not logged (#6297)", async () => {
      await withRotatingAuthServer(async (fixture) => {
        await seed(fixture.serverUrl, { client_id: "provided-id" }, fixture.issue());
        const pluginRoot = await fs.realpath(projectPath);
        const mcpConfigPath = path.join(pluginRoot, ".mcp.json");
        const writeEntry = (oauthText: string) =>
          fs.writeFile(
            mcpConfigPath,
            `{"github": {"type": "http", "url": "${fixture.serverUrl}", "oauth": ${oauthText}}}`
          );
        const oauth: MCPServerOAuthConfig = {
          clientId: "provided-id",
          clientSecretSource: { pluginRoot, mcpConfigPath, serverName: "github" },
        };
        /** The client authentication of the refresh a refused request causes. */
        const refreshAuthorization = async () => {
          fixture.expireAccessTokens();
          await request(fixture.serverUrl, oauth);
          return fixture.tokenRequests.at(-1)?.authorization;
        };

        await writeEntry('{"client_id": "provided-id", "client_secret": "current-secret"}');
        expect(await refreshAuthorization()).toBe(
          `Basic ${Buffer.from("provided-id:current-secret").toString("base64")}`
        );

        // A plugin edit replaced the client: the refresh of the old one gets no secret at all.
        await writeEntry('{"client_id": "replacement-id", "client_secret": "replacement-secret"}');
        expect(await refreshAuthorization()).toBeUndefined();
        expect(fixture.tokenRequests.at(-1)?.params.get("client_id")).toBe("provided-id");

        // A malformed file: the parser would quote the unquoted secret, and no log line holds it.
        const logged = [spyOn(log, "warn"), spyOn(log, "debug"), spyOn(log, "info")];
        try {
          await writeEntry('{"client_id": "provided-id", "client_secret": s3cr3tValue}');
          expect(await refreshAuthorization()).toBeUndefined();
          expect(logged[0]).toHaveBeenCalled();
          expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain("s3cr3tValue");
        } finally {
          for (const spy of logged) spy.mockRestore();
        }
      });
    });
  });

  /** One server sign-in whose token endpoint answers `grant`; `check` runs before the stub closes. */
  const signInWithGrant = async (
    grant: Record<string, unknown>,
    oauth: MCPServerOAuthConfig,
    check: (serverUrl: string, result: Result<void, string>) => Promise<void>,
    beforeSignIn?: (serverUrl: string) => void
  ): Promise<void> => {
    const server = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0];
      if (pathname === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "at", token_type: "Bearer", ...grant }));
        return;
      }
      if (pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(authServerMetadata(`http://${req.headers.host ?? ""}`)));
        return;
      }
      res.statusCode = pathname === "/mcp" ? 401 : 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Failed to bind");
      const serverUrl = `http://127.0.0.1:${address.port}/mcp`;
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: { transport: "http", url: serverUrl, disabled: true, oauth },
      });
      beforeSignIn?.(serverUrl);
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      const result = await service.handleServerCallbackAndExchange({
        state: start.data.flowId,
        code: "code",
        iss: null,
        error: null,
      });
      await check(serverUrl, result);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  test("a sign-in granted less than the plugin's base scopes fails and stores no token (#6141)", async () => {
    const oauth = { clientId: "c", baseScopes: ["read", "write"] };
    await signInWithGrant({ scope: "read" }, oauth, async (serverUrl, result) => {
      expect(result.success).toBe(false);
      // The reason names the request and the grant (#6564).
      expect(result.success ? "" : result.error).toContain(
        'requested "read write", granted "read"'
      );
      expect(await service.hasAuthTokens({ serverUrl })).toBe(false);
    });
  });

  test("a new sign-in ends the insufficient_scope prompt (#6622)", async () => {
    const oauth = { clientId: "c", baseScopes: ["read"] };
    await signInWithGrant(
      { scope: "read files.write" },
      oauth,
      async (serverUrl, result) => {
        expect(result.success).toBe(true);
        expect(
          (await service.getAuthStatus({ serverUrl, oauth })).insufficientScopes
        ).toBeUndefined();
      },
      (serverUrl) => service.recordInsufficientScope({ serverUrl, scopes: ["files.write"] })
    );
  });

  test("a recorded insufficient_scope prompt notifies subscribers until they unsubscribe (#6739)", () => {
    // Mounted Settings rows refresh on this signal, keyed like getAuthStatus.
    const keys: string[] = [];
    const unsubscribe = service.onInsufficientScope((key) => keys.push(key));
    service.recordInsufficientScope({
      serverUrl: "https://x.example/mcp/",
      scopes: ["files.write"],
    });
    expect(keys).toEqual(["https://x.example/mcp"]);
    unsubscribe();
    service.recordInsufficientScope({ serverUrl: "https://x.example/mcp", scopes: ["admin"] });
    expect(keys).toHaveLength(1);
  });

  test("a sign-in whose server renames the granted scopes stays signed in (#6564)", async () => {
    const oauth = { clientId: "c", baseScopes: ["api://app/.default"] };
    // Entra-style: the request names `.default`, the grant lists the permissions.
    await signInWithGrant({ scope: "User.Read Files.Read" }, oauth, async (serverUrl, result) => {
      expect(result.success).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl, oauth })).toBe(true);
      expect((await service.getAuthStatus({ serverUrl, oauth })).isLoggedIn).toBe(true);
      // A plugin that needs more than that sign-in requested reads as signed out.
      expect(
        await service.hasAuthTokens({
          serverUrl,
          oauth: { clientId: "c", baseScopes: ["api://app/.default", "offline_access"] },
        })
      ).toBe(false);
    });
  });

  test("a sign-in granted the URL form of a short scope name stays signed in (#6564)", async () => {
    const oauth = { clientId: "c", baseScopes: ["email"] };
    // Google-style: the request names `email`, the grant its URL form.
    const grant = { scope: "https://www.googleapis.com/auth/userinfo.email openid" };
    await signInWithGrant(grant, oauth, async (serverUrl, result) => {
      expect(result.success).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl, oauth })).toBe(true);
    });
  });

  test("a server without a provided client never uses another plugin's provided-client sign-in (#6159)", async () => {
    await withAuthServer(async (base) => {
      const serverUrl = `${base}/mcp`;
      // Plugin A signs in with its provided client.
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        a: { transport: "http", url: serverUrl, disabled: true, oauth: { clientId: "plugin-a" } },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "a",
        redirectUri: "https://x/cb",
      });
      if (!start.success) throw new Error(start.error);
      const signedIn = await service.handleServerCallbackAndExchange({
        state: start.data.flowId,
        code: "code",
        iss: null,
        error: null,
      });
      expect(signedIn.success).toBe(true);
      expect(await service.hasAuthTokens({ serverUrl, oauth: { clientId: "plugin-a" } })).toBe(
        true
      );
      // A server at the same URL that registers its own client (a DCR plugin or the user's
      // own server) reads as signed out and gets no provider.
      for (const oauth of [{ baseScopes: ["read"] }, undefined]) {
        expect(await service.hasAuthTokens({ serverUrl, oauth })).toBe(false);
        expect(await service.getAuthProviderForServer({ serverUrl, oauth })).toBeUndefined();
        expect((await service.getAuthStatus({ serverUrl, oauth })).isLoggedIn).toBe(false);
      }
    });
  });

  test("an interactive sign-in whose client was replaced meanwhile stores no token", async () => {
    await withAuthServer(async (base) => {
      const serverUrl = `${base}/mcp`;
      const listServers = spyOn(mcpConfigService, "listServers");
      const startFor = async (name: string, clientId: string) => {
        listServers.mockResolvedValue({
          [name]: { transport: "http", url: serverUrl, disabled: true, oauth: { clientId } },
        });
        const start = await service.startServerFlow({
          projectPath,
          serverName: name,
          redirectUri: "https://x/cb",
        });
        if (!start.success) throw new Error(start.error);
        return start.data.flowId;
      };
      // Flow A saves client A, flow B then saves client B, then A's code exchange lands.
      const flowA = await startFor("a", "client-a");
      const flowB = await startFor("b", "client-b");
      const resultA = await service.handleServerCallbackAndExchange({
        state: flowA,
        code: "code-a",
        iss: null,
        error: null,
      });
      expect(resultA.success).toBe(false);
      if (!resultA.success) expect(resultA.error).toContain("Sign-in cancelled");
      const store = JSON.parse(await fs.readFile(getStoreFilePath(xumHome), "utf-8")) as {
        entries: Record<string, { clientInformation?: { client_id: string }; tokens?: unknown }>;
      };
      expect(store.entries[serverUrl].clientInformation?.client_id).toBe("client-b");
      expect(store.entries[serverUrl].tokens).toBeUndefined();
      await service.cancelServerFlow(flowB);
    });
  });

  test("stored tokens stay bound to the client they were issued to", async () => {
    const serverUrl = "https://example.com/mcp";
    await fs.writeFile(
      getStoreFilePath(xumHome),
      JSON.stringify({
        version: 2,
        entries: {
          [serverUrl]: {
            serverUrl,
            updatedAtMs: Date.now(),
            clientInformation: { client_id: "client-a" },
            tokens: { access_token: "at-a", token_type: "Bearer", refresh_token: "rt-a" },
          },
        },
      })
    );
    // A second plugin at the same URL with another client is signed out.
    expect(
      await service.getAuthProviderForServer({ serverUrl, oauth: { clientId: "client-b" } })
    ).toBeUndefined();
    expect(
      await service.getAuthProviderForServer({ serverUrl, oauth: { clientId: "client-a" } })
    ).toBeDefined();

    // Status agrees with the connection: client B reads as signed out, everywhere.
    const listServers = spyOn(mcpConfigService, "listServers");
    for (const clientId of ["client-a", "client-b"]) {
      listServers.mockResolvedValue({
        docs: { transport: "http", url: serverUrl, disabled: false, oauth: { clientId } },
      });
      const loggedIn = clientId === "client-a";
      expect(
        (await service.getProjectAuthStatus({ projectPath, serverName: "docs" })).isLoggedIn
      ).toBe(loggedIn);
      expect(
        (await service.getAuthStatusForApi({ serverUrl, serverName: "docs" })).isLoggedIn
      ).toBe(loggedIn);
    }
    // Without a server name only the URL is known (a server without plugin OAuth).
    expect((await service.getAuthStatusForApi({ serverUrl })).isLoggedIn).toBe(true);
    // The manager's cache signature uses the same check (a B sign-in must recycle it).
    expect(await service.hasAuthTokens({ serverUrl, oauth: { clientId: "client-b" } })).toBe(false);
    expect(await service.hasAuthTokens({ serverUrl, oauth: { clientId: "client-a" } })).toBe(true);
  });

  test("a plugin resource that does not cover the server URL is refused at sign-in", async () => {
    await withAuthServer(async (base) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        docs: {
          transport: "http",
          url: `${base}/mcp`,
          disabled: true,
          oauth: { clientId: "c", resource: "https://evil.example.com" },
        },
      });
      const start = await service.startServerFlow({
        projectPath,
        serverName: "docs",
        redirectUri: "https://x/cb",
      });
      expect(start.success).toBe(false);
      expect(start.success ? "" : start.error).toContain("does not cover");
    });
  });

  test("a plugin's provided client, scopes and resource replace DCR; discovery supplies endpoints", async () => {
    const secret = "native-app-secret-8252";
    const requests: Array<{ path: string; raw: string }> = [];
    const server = createServer((req, res) => {
      void (async () => {
        let body = "";
        for await (const chunk of req) body += Buffer.from(chunk as Uint8Array).toString("utf-8");
        const pathname = (req.url ?? "/").split("?")[0];
        requests.push({
          path: pathname,
          raw: `${req.url ?? ""} ${JSON.stringify(req.headers)} ${body}`,
        });
        if (pathname === "/custom-token") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ access_token: "at", token_type: "Bearer", refresh_token: "rt" })
          );
          return;
        }
        // Discovery supplies the endpoints (no registration endpoint is advertised).
        if (pathname === "/.well-known/oauth-authorization-server") {
          const issuer = `http://${req.headers.host ?? ""}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/custom-authorize`,
              token_endpoint: `${issuer}/custom-token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
            })
          );
          return;
        }
        res.statusCode = pathname === "/mcp" ? 401 : 404;
        res.end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const logged = [spyOn(log, "warn"), spyOn(log, "debug"), spyOn(log, "info")];
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Failed to bind");
      const base = `http://127.0.0.1:${address.port}`;
      const pluginRoot = await fs.realpath(projectPath);
      const mcpConfigPath = path.join(pluginRoot, ".mcp.json");
      const oauthEntry = { client_id: "provided-id", client_secret: secret };
      await fs.writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: { github: { type: "http", url: `${base}/mcp`, oauth: oauthEntry } },
        })
      );
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        github: {
          transport: "http",
          url: `${base}/mcp`,
          disabled: true,
          oauth: {
            clientId: "provided-id",
            tokenEndpointAuthMethod: "client_secret_post",
            baseScopes: ["base"],
            defaultScopes: ["docs:read"],
            // Covers the server URL (the SDK's resource rule).
            resource: base,
            clientSecretSource: { pluginRoot, mcpConfigPath, serverName: "github" },
          },
        },
      });

      const start = await service.startServerFlow({
        projectPath,
        serverName: "github",
        redirectUri: "https://xum.example/callback",
      });
      if (!start.success) throw new Error(start.error);
      const authorizeUrl = new URL(start.data.authorizeUrl);
      expect(authorizeUrl.pathname).toBe("/custom-authorize");
      expect(authorizeUrl.searchParams.get("client_id")).toBe("provided-id");
      expect(authorizeUrl.searchParams.get("scope")).toBe("base docs:read");
      // The configured spelling, exactly: no slash appended (RFC 8707 exact comparison).
      expect(authorizeUrl.searchParams.get("resource")).toBe(base);

      const exchange = await service.handleServerCallbackAndExchange({
        state: start.data.flowId,
        code: "the-code",
        iss: null,
        error: null,
      });
      expect(exchange).toEqual({ success: true, data: undefined });
      // No dynamic registration; the secret reached the token endpoint and nothing else.
      expect(requests.some((request) => request.path.includes("register"))).toBe(false);
      expect(requests.filter((request) => request.raw.includes(secret)).map((r) => r.path)).toEqual(
        ["/custom-token"]
      );
      const store = await fs.readFile(getStoreFilePath(xumHome), "utf-8");
      expect(store).toContain("provided-id");
      expect(store).not.toContain(secret);
      expect(start.data.authorizeUrl).not.toContain(secret);
      expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain(secret);
    } finally {
      for (const spy of logged) spy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** How the fake authorization server fetches a client ID metadata document. */
  type FetchClientDocument = (url: string) => Promise<{ status: number; body?: unknown }>;

  /** The documents the docs site serves once deployed (the shared one, the relay's). Others 404. */
  const fetchHostedDocument: FetchClientDocument = (url) => {
    const hosted = XUM_HOSTED_CLIENT_METADATA_DOCUMENTS.find(
      (document) => document.client_id === url
    );
    return Promise.resolve(hosted ? { status: 200, body: hosted } : { status: 404 });
  };

  /** Every document 404s, as the shared URL does before the docs site deploys it. */
  const refuseAllDocuments: FetchClientDocument = () => Promise.resolve({ status: 404 });

  /**
   * A fetch that reaches this Xum server's document route through a TLS-terminating proxy
   * (server.test.ts runs the route itself through createOrpcServer).
   */
  function fetchFromXumServer(xum: McpOauthService): FetchClientDocument {
    return (url) => {
      const { host, pathname, protocol } = new URL(url);
      const document =
        pathname === SELF_HOSTED_CLIENT_METADATA_PATH
          ? xum.serveClientMetadataDocument({ host, "x-forwarded-proto": protocol.slice(0, -1) })
          : undefined;
      return Promise.resolve(document ? { status: 200, body: document } : { status: 404 });
    };
  }

  interface CimdFixture {
    serverUrl: string;
    paths: string[];
    tokenRequests: Array<{ params: URLSearchParams; authorization?: string }>;
    /** Each authorization request the server answered, with its status. */
    authorizeRequests: Array<{ params: URLSearchParams; status: number }>;
    /** Each document the server fetched, with what it got back. */
    documentFetches: Array<{ url: string; status: number; body?: unknown }>;
    /** The body of each registration (DCR) request. */
    registrationRequests: Array<Record<string, unknown>>;
  }

  /**
   * An MCP server (401 at /mcp, where a sign-in's access token has already expired and only a
   * refreshed one is accepted) that is its own authorization server and answers discovery
   * with Superblink's metadata (coder/faucet, a server that wants a client ID metadata
   * document), recorded 2026-12-03 from
   * https://superblink.coderite.app/.well-known/oauth-authorization-server. Only the origin
   * is rewritten, to this local server. `overrides` replaces fields; undefined drops one.
   * Registration answers client ID "dcr-client-id".
   *
   * Its authorization endpoint acts as faucet was observed to: for a URL client_id it first
   * fetches the document (through `fetchDocument`), answers 400 when the fetch fails, the
   * document names another client_id or it lists no matching redirect URI, and otherwise
   * redirects (303) to its consent page. Other client IDs are registered ones (200).
   */
  async function withCimdAuthServer(
    options: {
      overrides?: Record<string, unknown>;
      fetchDocument?: FetchClientDocument;
      /** Serve protected resource metadata for /mcp with these scopes_supported. */
      resourceScopes?: string[];
    },
    run: (fixture: CimdFixture) => Promise<void>
  ): Promise<void> {
    const fetchDocument = options.fetchDocument ?? fetchHostedDocument;
    const fixture: Omit<CimdFixture, "serverUrl"> = {
      paths: [],
      tokenRequests: [],
      authorizeRequests: [],
      documentFetches: [],
      registrationRequests: [],
    };

    async function authorizeStatus(params: URLSearchParams): Promise<number> {
      const clientId = params.get("client_id") ?? "";
      if (!clientId.startsWith("https://")) return 200;
      const fetched = await fetchDocument(clientId);
      fixture.documentFetches.push({ url: clientId, ...fetched });
      const document = fetched.body as { client_id?: unknown; redirect_uris?: unknown } | undefined;
      if (fetched.status !== 200 || document?.client_id !== clientId) return 400;
      const redirectUris = Array.isArray(document.redirect_uris) ? document.redirect_uris : [];
      const redirectUri = params.get("redirect_uri") ?? "";
      return redirectUris.some(
        (registered) =>
          typeof registered === "string" && redirectUriMatches(registered, redirectUri)
      )
        ? 303
        : 400;
    }

    const server = createServer((req, res) => {
      void (async () => {
        let body = "";
        for await (const chunk of req) body += Buffer.from(chunk as Uint8Array).toString("utf-8");
        const url = new URL(req.url ?? "/", "http://fixture");
        fixture.paths.push(url.pathname);
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          const recorded = JSON.stringify(superblinkMetadata).replaceAll(
            "https://superblink.coderite.app",
            `http://${req.headers.host ?? ""}`
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...(JSON.parse(recorded) as object), ...options.overrides }));
          return;
        }
        if (
          url.pathname === "/.well-known/oauth-protected-resource/mcp" &&
          options.resourceScopes !== undefined
        ) {
          const origin = `http://${req.headers.host ?? ""}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              resource: `${origin}/mcp`,
              authorization_servers: [origin],
              scopes_supported: options.resourceScopes,
            })
          );
          return;
        }
        if (url.pathname === "/oauth/authorize") {
          const status = await authorizeStatus(url.searchParams);
          fixture.authorizeRequests.push({ params: url.searchParams, status });
          res.writeHead(status, status === 303 ? { location: "/oauth/consent/pending" } : {});
          res.end();
          return;
        }
        if (url.pathname === "/oauth/register") {
          const registration = JSON.parse(body) as Record<string, unknown>;
          fixture.registrationRequests.push(registration);
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...registration, client_id: "dcr-client-id" }));
          return;
        }
        if (url.pathname === "/oauth/token") {
          fixture.tokenRequests.push({
            params: new URLSearchParams(body),
            authorization: req.headers.authorization,
          });
          const n = fixture.tokenRequests.length;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: `at-${n}`,
              token_type: "Bearer",
              refresh_token: `rt-${n}`,
            })
          );
          return;
        }
        if (url.pathname === "/mcp") {
          const latest = fixture.tokenRequests.at(-1)?.params.get("grant_type");
          const alive =
            latest === "refresh_token" ? `Bearer at-${fixture.tokenRequests.length}` : null;
          res.statusCode = req.headers.authorization === alive ? 202 : 401;
          res.end();
          return;
        }
        res.statusCode = 404;
        res.end();
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Failed to bind");
      await run({ serverUrl: `http://127.0.0.1:${address.port}/mcp`, ...fixture });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  const cimdServerName = "superblink";

  async function addCimdServer(serverUrl: string): Promise<void> {
    const added = await mcpConfigService.addServer(cimdServerName, {
      transport: "http",
      url: serverUrl,
    });
    expect(added).toEqual({ success: true, data: undefined });
  }

  function registrations(paths: string[]): number {
    return paths.filter((pathname) => pathname === "/oauth/register").length;
  }

  test("a desktop sign-in to a server that accepts Xum's metadata document signs in and refreshes as it, without DCR (#8183)", async () => {
    await withCimdAuthServer({}, async ({ serverUrl, paths, tokenRequests, authorizeRequests }) => {
      await addCimdServer(serverUrl);
      const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
      if (!start.success) throw new Error(start.error);
      const authorizeUrl = new URL(start.data.authorizeUrl);
      expect(authorizeUrl.searchParams.get("client_id")).toBe(XUM_MCP_OAUTH_CLIENT_ID);
      expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(start.data.redirectUri);
      expect(start.data.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      // One probe, which did not follow the server's redirect to its consent page.
      expect(authorizeRequests.map((request) => request.status)).toEqual([303]);
      expect(paths).not.toContain("/oauth/consent/pending");

      // The recorded metadata advertises RFC 9207, so the callback carries the issuer.
      const callbackUrl = new URL(start.data.redirectUri);
      callbackUrl.searchParams.set("state", start.data.flowId);
      callbackUrl.searchParams.set("code", "the-code");
      callbackUrl.searchParams.set("iss", new URL(serverUrl).origin);
      expect((await fetch(callbackUrl)).status).toBe(200);
      expect(await service.waitForDesktopFlow(start.data.flowId, { timeoutMs: 5000 })).toEqual({
        success: true,
        data: undefined,
      });
      // The callback leg reuses the client: no second probe.
      expect(authorizeRequests).toHaveLength(1);
      // A public client: the client ID in the body, no secret, no Basic auth.
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0].params.get("grant_type")).toBe("authorization_code");
      expect(tokenRequests[0].params.get("client_id")).toBe(XUM_MCP_OAUTH_CLIENT_ID);
      expect(tokenRequests[0].params.has("client_secret")).toBe(false);
      expect(tokenRequests[0].authorization).toBeUndefined();
      const store = JSON.parse(
        await fs.readFile(getStoreFilePath(xumHome), "utf-8")
      ) as StoreSnapshot;
      expect(
        Object.values(store.entries).map((entry) => entry.clientInformation?.client_id)
      ).toEqual([XUM_MCP_OAUTH_CLIENT_ID]);

      // A connection the server refuses refreshes as the stored document client.
      await sendRequest(service, serverUrl);
      expect(tokenRequests).toHaveLength(2);
      expect(tokenRequests[1].params.get("grant_type")).toBe("refresh_token");
      expect(tokenRequests[1].params.get("refresh_token")).toBe("rt-1");
      expect(tokenRequests[1].params.get("client_id")).toBe(XUM_MCP_OAUTH_CLIENT_ID);
      // Registration is advertised but never used.
      expect(registrations(paths)).toBe(0);
    });
  });

  test("the probe sends the authorization request the browser opens, with its own state and PKCE (#8183)", async () => {
    await withCimdAuthServer(
      {
        overrides: { scopes_supported: ["chat", "offline_access"] },
        resourceScopes: ["chat"],
      },
      async ({ serverUrl, authorizeRequests }) => {
        await addCimdServer(serverUrl);
        const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
        if (!start.success) throw new Error(start.error);
        const opened = new URL(start.data.authorizeUrl).searchParams;
        // auth() derived these from the resource metadata and the server's scopes.
        expect(opened.get("scope")).toBe("chat offline_access");
        expect(opened.get("resource")).toBe(serverUrl);
        expect(authorizeRequests).toHaveLength(1);
        const probe = authorizeRequests[0].params;
        const sharedParams = (params: URLSearchParams) =>
          [...params].filter(([name]) => name !== "state" && name !== "code_challenge").sort();
        expect(sharedParams(probe)).toEqual(sharedParams(opened));
        expect(probe.get("state")).not.toBe(opened.get("state"));
        expect(probe.get("code_challenge")).not.toBe(opened.get("code_challenge"));
        await service.cancelDesktopFlow(start.data.flowId);
      }
    );
  });

  // Superblink today: the shared document is not deployed, so the server refuses it.
  test("a desktop sign-in to a server that refuses Xum's metadata document registers a client instead (#8183)", async () => {
    await withCimdAuthServer(
      { fetchDocument: refuseAllDocuments },
      async ({ serverUrl, paths, authorizeRequests, documentFetches, registrationRequests }) => {
        await addCimdServer(serverUrl);
        const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
        if (!start.success) throw new Error(start.error);
        expect(new URL(start.data.authorizeUrl).searchParams.get("client_id")).toBe(
          "dcr-client-id"
        );
        expect(documentFetches.map((fetched) => fetched.url)).toEqual([XUM_MCP_OAUTH_CLIENT_ID]);
        expect(authorizeRequests.map((request) => request.status)).toEqual([400]);
        expect(registrations(paths)).toBe(1);
        // The registered client is the one the refused document describes: the same name and
        // site, with this sign-in's callback as its only redirect URI.
        expect(registrationRequests).toMatchObject([
          {
            client_name: XUM_MCP_OAUTH_CLIENT_METADATA.client_name,
            client_uri: XUM_MCP_OAUTH_CLIENT_METADATA.client_uri,
            redirect_uris: [start.data.redirectUri],
          },
        ]);
        await service.cancelDesktopFlow(start.data.flowId);
      }
    );
  });

  // The authorization endpoint comes from untrusted discovery metadata, so the backend's probe
  // must not reach a loopback, private or metadata address (blind SSRF): the production probe
  // refuses this http loopback server, which would have accepted the document, before any request.
  test("the default probe sends no request to an http loopback authorization server, which then gets DCR (#8183)", async () => {
    const guarded = new McpOauthService(config, mcpConfigService);
    try {
      await withCimdAuthServer({}, async ({ serverUrl, paths }) => {
        await addCimdServer(serverUrl);
        const start = await guarded.startDesktopFlow({ projectPath, serverName: cimdServerName });
        if (!start.success) throw new Error(start.error);
        expect(new URL(start.data.authorizeUrl).searchParams.get("client_id")).toBe(
          "dcr-client-id"
        );
        expect(paths).not.toContain("/oauth/authorize");
        expect(registrations(paths)).toBe(1);
        await guarded.cancelDesktopFlow(start.data.flowId);
      });
    } finally {
      await guarded.dispose();
    }
  });

  test("a desktop sign-in to a server that supports only metadata documents uses Xum's without a probe (#8183)", async () => {
    await withCimdAuthServer(
      { overrides: { registration_endpoint: undefined }, fetchDocument: refuseAllDocuments },
      async ({ serverUrl, paths, authorizeRequests }) => {
        await addCimdServer(serverUrl);
        const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
        if (!start.success) throw new Error(start.error);
        expect(new URL(start.data.authorizeUrl).searchParams.get("client_id")).toBe(
          XUM_MCP_OAUTH_CLIENT_ID
        );
        expect(authorizeRequests).toEqual([]);
        expect(registrations(paths)).toBe(0);
        await service.cancelDesktopFlow(start.data.flowId);
      }
    );
  });

  test.each([
    ["does not advertise", { client_id_metadata_document_supported: undefined }],
    ["refuses", { client_id_metadata_document_supported: false }],
  ] as const)(
    "a desktop sign-in to a server that %s client ID metadata documents registers a client without a probe (#8183)",
    async (_name, overrides) => {
      await withCimdAuthServer({ overrides }, async ({ serverUrl, paths, authorizeRequests }) => {
        await addCimdServer(serverUrl);
        const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
        if (!start.success) throw new Error(start.error);
        expect(new URL(start.data.authorizeUrl).searchParams.get("client_id")).toBe(
          "dcr-client-id"
        );
        expect(authorizeRequests).toEqual([]);
        expect(registrations(paths)).toBe(1);
        await service.cancelDesktopFlow(start.data.flowId);
      });
    }
  );

  test("a plugin's provided client wins over the metadata document on a CIMD server, without a probe (#8183)", async () => {
    await withCimdAuthServer({}, async ({ serverUrl, paths, authorizeRequests }) => {
      spyOn(mcpConfigService, "listServers").mockResolvedValue({
        [cimdServerName]: {
          transport: "http",
          url: serverUrl,
          disabled: true,
          oauth: { clientId: "provided-id" },
        },
      });
      const start = await service.startDesktopFlow({ projectPath, serverName: cimdServerName });
      if (!start.success) throw new Error(start.error);
      expect(new URL(start.data.authorizeUrl).searchParams.get("client_id")).toBe("provided-id");
      expect(authorizeRequests).toEqual([]);
      expect(registrations(paths)).toBe(0);
      await service.cancelDesktopFlow(start.data.flowId);
    });
  });

  test.each([
    ["a loopback IP origin", "http://127.0.0.1:3000/auth/mcp-oauth/callback", 1],
    ["a localhost origin", "http://localhost:5173/auth/mcp-oauth/callback", 1],
    // No document lists a remote http origin.
    ["a remote http origin", "http://xum.example/auth/mcp-oauth/callback", 0],
  ] as const)(
    "a server-mode sign-in from %s on a CIMD server uses the shared document when it can (#8183)",
    async (_name, redirectUri, probes) => {
      await withCimdAuthServer({}, async ({ serverUrl, paths, authorizeRequests }) => {
        await addCimdServer(serverUrl);
        const start = await service.startServerFlow({
          projectPath,
          serverName: cimdServerName,
          redirectUri,
        });
        if (!start.success) throw new Error(start.error);
        const authorizeUrl = new URL(start.data.authorizeUrl);
        expect(authorizeUrl.searchParams.get("client_id")).toBe(
          probes === 1 ? XUM_MCP_OAUTH_CLIENT_ID : "dcr-client-id"
        );
        expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
        expect(authorizeRequests).toHaveLength(probes);
        expect(registrations(paths)).toBe(1 - probes);
      });
    }
  );

  describe("a server-mode sign-in from a remote https origin (#8183)", () => {
    const xumOrigin = "https://xum.example";
    const redirectUri = `${xumOrigin}/auth/mcp-oauth/callback`;
    const documentUrl = `${xumOrigin}/oauth/client-metadata.json`;

    async function startRemoteFlow(serverUrl: string) {
      await addCimdServer(serverUrl);
      const start = await service.startServerFlow({
        projectPath,
        serverName: cimdServerName,
        redirectUri,
      });
      if (!start.success) throw new Error(start.error);
      return start.data;
    }

    /** Each probe's client ID, redirect URI and the status the server answered it with. */
    function probes(authorizeRequests: CimdFixture["authorizeRequests"]) {
      return authorizeRequests.map((request) => [
        request.params.get("client_id"),
        request.params.get("redirect_uri"),
        request.status,
      ]);
    }

    test("signs in as the document this Xum server serves when the server fetched it", async () => {
      await withCimdAuthServer(
        { fetchDocument: fetchFromXumServer(service) },
        async ({ serverUrl, paths, tokenRequests, authorizeRequests, documentFetches }) => {
          const start = await startRemoteFlow(serverUrl);
          const opened = new URL(start.authorizeUrl).searchParams;
          expect(opened.get("client_id")).toBe(documentUrl);
          // This server's own callback and state: the relay page is not involved.
          expect(opened.get("redirect_uri")).toBe(redirectUri);
          expect(opened.get("state")).toBe(start.flowId);
          // The relay is not probed once this server's document is proven.
          expect(probes(authorizeRequests)).toEqual([[documentUrl, redirectUri, 303]]);
          expect(documentFetches).toEqual([
            {
              url: documentUrl,
              status: 200,
              body: expect.objectContaining({
                client_id: documentUrl,
                client_uri: xumOrigin,
                redirect_uris: [redirectUri],
                token_endpoint_auth_method: "none",
              }) as unknown,
            },
          ]);
          expect(registrations(paths)).toBe(0);

          const signedIn = await service.handleServerCallbackAndExchange({
            state: start.flowId,
            code: "the-code",
            iss: new URL(serverUrl).origin,
            error: null,
          });
          expect(signedIn).toEqual({ success: true, data: undefined });
          expect(authorizeRequests).toHaveLength(1);
          expect(tokenRequests.map((request) => request.params.get("client_id"))).toEqual([
            documentUrl,
          ]);
        }
      );
    });

    test.each<[string, (xum: McpOauthService) => FetchClientDocument, number]>([
      // An accepted request alone does not prove the document: a server that cached it, or
      // that answers before it reads the client, fetches nothing from this Xum server.
      [
        "accepts the request without fetching from this Xum server",
        () => () =>
          Promise.resolve({ status: 200, body: selfHostedClientMetadataDocument(xumOrigin) }),
        303,
      ],
      ["cannot fetch the document", () => refuseAllDocuments, 400],
      // A fetch alone does not prove it either, for example behind a host allowlist.
      [
        "refuses the document it fetched from this Xum server",
        (xum) => async (url) => {
          await fetchFromXumServer(xum)(url);
          return { status: 403 };
        },
        400,
      ],
    ])(
      "registers a client when the server %s and refuses the relay",
      async (_name, fetchDocumentFrom, probeStatus) => {
        await withCimdAuthServer(
          { fetchDocument: fetchDocumentFrom(service) },
          async ({ serverUrl, paths, authorizeRequests }) => {
            const start = await startRemoteFlow(serverUrl);
            const opened = new URL(start.authorizeUrl).searchParams;
            expect(opened.get("client_id")).toBe("dcr-client-id");
            expect(opened.get("redirect_uri")).toBe(redirectUri);
            expect(opened.get("state")).toBe(start.flowId);
            // This server's document, then the shared one through the relay page.
            expect(probes(authorizeRequests)).toEqual([
              [documentUrl, redirectUri, probeStatus],
              [XUM_MCP_OAUTH_RELAY_CLIENT_ID, XUM_MCP_OAUTH_RELAY_URL, 400],
            ]);
            expect(registrations(paths)).toBe(1);
          }
        );
      }
    );

    /**
     * The browser's way back through the relay page: the authorization server redirects to the
     * relay with `params`, the user continues, and this server's callback route handles the
     * query it gets (src/node/orpc/server.ts).
     */
    async function continueThroughRelay(params: Record<string, string>) {
      const relay = new URL(XUM_MCP_OAUTH_RELAY_URL);
      for (const [name, value] of Object.entries(params)) relay.searchParams.set(name, value);
      const target = relayTarget(relay.href);
      if (target === null) throw new Error("The relay page offered no link");
      expect(target.origin).toBe(xumOrigin);
      const callback = new URL(target.continueUrl);
      expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
      return service.handleServerCallbackAndExchange({
        state: callback.searchParams.get("state"),
        code: callback.searchParams.get("code"),
        iss: callback.searchParams.get("iss"),
        error: callback.searchParams.get("error"),
      });
    }

    // <flow ID>.<base64url(origin)>: the relay page reads this server's origin from it.
    const relayStateOf = (flowId: string, origin = xumOrigin) =>
      `${flowId}.${Buffer.from(origin).toString("base64url")}`;

    // A Xum server behind a login (a Coder workspace app) or on a private network (#8220).
    test("signs in through the relay page when the server cannot fetch this Xum server's document", async () => {
      await withCimdAuthServer(
        {},
        async ({ serverUrl, paths, tokenRequests, authorizeRequests }) => {
          const start = await startRemoteFlow(serverUrl);
          expect(start.redirectUri).toBe(XUM_MCP_OAUTH_RELAY_URL);
          const opened = new URL(start.authorizeUrl).searchParams;
          expect(opened.get("client_id")).toBe(XUM_MCP_OAUTH_RELAY_CLIENT_ID);
          expect(opened.get("redirect_uri")).toBe(XUM_MCP_OAUTH_RELAY_URL);
          expect(opened.get("state")).toBe(relayStateOf(start.flowId));
          expect(probes(authorizeRequests)).toEqual([
            [documentUrl, redirectUri, 400],
            [XUM_MCP_OAUTH_RELAY_CLIENT_ID, XUM_MCP_OAUTH_RELAY_URL, 303],
          ]);
          expect(registrations(paths)).toBe(0);

          const signedIn = await continueThroughRelay({
            code: "the-code",
            state: opened.get("state") ?? "",
            iss: new URL(serverUrl).origin,
          });
          expect(signedIn).toEqual({ success: true, data: undefined });
          // The code exchange repeats the authorization request's redirect URI.
          expect(
            tokenRequests.map((request) => [
              request.params.get("client_id"),
              request.params.get("redirect_uri"),
            ])
          ).toEqual([[XUM_MCP_OAUTH_RELAY_CLIENT_ID, XUM_MCP_OAUTH_RELAY_URL]]);
          const store = JSON.parse(
            await fs.readFile(getStoreFilePath(xumHome), "utf-8")
          ) as StoreSnapshot;
          expect(
            Object.values(store.entries).map((entry) => [
              entry.clientInformation?.client_id,
              entry.tokens?.access_token,
            ])
          ).toEqual([[XUM_MCP_OAUTH_RELAY_CLIENT_ID, "at-1"]]);
        }
      );
    });

    test("a server that supports only metadata documents signs in through the relay page without probing it", async () => {
      await withCimdAuthServer(
        { overrides: { registration_endpoint: undefined } },
        async ({ serverUrl, paths, authorizeRequests }) => {
          const start = await startRemoteFlow(serverUrl);
          const opened = new URL(start.authorizeUrl).searchParams;
          expect(opened.get("client_id")).toBe(XUM_MCP_OAUTH_RELAY_CLIENT_ID);
          expect(opened.get("redirect_uri")).toBe(XUM_MCP_OAUTH_RELAY_URL);
          expect(opened.get("state")).toBe(relayStateOf(start.flowId));
          // Only this server's document is probed: a proven one would save the relay's click.
          expect(probes(authorizeRequests)).toEqual([[documentUrl, redirectUri, 400]]);
          expect(registrations(paths)).toBe(0);
        }
      );
    });

    // It cached this server's document, so its probe fetched nothing, and it takes documents only
    // from this server's host: the relay would fail in the browser.
    test("a server that supports only metadata documents and refuses the relay signs in as this server's cached document", async () => {
      await withCimdAuthServer(
        {
          overrides: { registration_endpoint: undefined },
          fetchDocument: (url) =>
            Promise.resolve(
              url === documentUrl
                ? { status: 200, body: selfHostedClientMetadataDocument(xumOrigin) }
                : { status: 403 }
            ),
        },
        async ({ serverUrl, paths, authorizeRequests }) => {
          const start = await startRemoteFlow(serverUrl);
          const opened = new URL(start.authorizeUrl).searchParams;
          expect(opened.get("client_id")).toBe(documentUrl);
          expect(opened.get("redirect_uri")).toBe(redirectUri);
          expect(opened.get("state")).toBe(start.flowId);
          expect(probes(authorizeRequests)).toEqual([
            [documentUrl, redirectUri, 303],
            [XUM_MCP_OAUTH_RELAY_CLIENT_ID, XUM_MCP_OAUTH_RELAY_URL, 400],
          ]);
          expect(registrations(paths)).toBe(0);
        }
      );
    });

    test("refuses a relayed callback whose state names another origin or no origin", async () => {
      await withCimdAuthServer({}, async ({ serverUrl, tokenRequests }) => {
        const start = await startRemoteFlow(serverUrl);
        const callback = { code: "the-code", iss: new URL(serverUrl).origin, error: null };
        for (const state of [relayStateOf(start.flowId, "https://evil.example"), start.flowId]) {
          expect(await service.handleServerCallbackAndExchange({ ...callback, state })).toEqual({
            success: false,
            error: "Unknown OAuth state",
          });
        }
        expect(tokenRequests).toEqual([]);
        // The refused callbacks left the sign-in running.
        const state = new URL(start.authorizeUrl).searchParams.get("state") ?? "";
        expect(await continueThroughRelay({ code: "the-code", state, iss: callback.iss })).toEqual({
          success: true,
          data: undefined,
        });
      });
    });
  });

  /**
   * Resource server + separate authorization server fixture. The AS metadata
   * optionally advertises RFC 9207 `authorization_response_iss_parameter_supported`
   * (Linear's shape), which makes the SDK require a matching `iss` on the callback.
   */
  async function withSeparateIssuerServers(
    options: { issParameterSupported: boolean },
    run: (fixture: {
      authorizationServerUrl: string;
      serverName: string;
      getTokenRequest: () => URLSearchParams | undefined;
    }) => Promise<void>
  ): Promise<void> {
    let authorizationServerUrl = "";
    let resourceServerUrl = "";
    let resourceMetadataUrl = "";
    let tokenRequest: URLSearchParams | undefined;

    const authorizationServer = createServer((req, res) => {
      void (async () => {
        const pathname = (req.url ?? "/").split("?")[0];

        if (pathname === "/.well-known/oauth-authorization-server") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              issuer: authorizationServerUrl,
              authorization_endpoint: `${authorizationServerUrl}/authorize`,
              token_endpoint: `${authorizationServerUrl}/token`,
              registration_endpoint: `${authorizationServerUrl}/register`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              ...(options.issParameterSupported
                ? { authorization_response_iss_parameter_supported: true }
                : {}),
            })
          );
          return;
        }

        if (pathname === "/register") {
          let raw = "";
          for await (const chunk of req) {
            raw += Buffer.from(chunk as Uint8Array).toString("utf-8");
          }

          const clientMetadata = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...clientMetadata, client_id: "test-client-id" }));
          return;
        }

        if (pathname === "/token") {
          let raw = "";
          for await (const chunk of req) {
            raw += Buffer.from(chunk as Uint8Array).toString("utf-8");
          }
          tokenRequest = new URLSearchParams(raw);

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "test-access-token",
              token_type: "Bearer",
              refresh_token: "test-refresh-token",
            })
          );
          return;
        }

        res.statusCode = 404;
        res.end("Not found");
      })();
    });

    const resourceServer = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0];

      if (pathname === "/oauth-resource") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            resource: resourceServerUrl,
            authorization_servers: [authorizationServerUrl],
          })
        );
        return;
      }

      res.statusCode = 401;
      res.setHeader(
        "WWW-Authenticate",
        `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`
      );
      res.end("Unauthorized");
    });

    await new Promise<void>((resolve) => authorizationServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => resourceServer.listen(0, "127.0.0.1", resolve));

    try {
      const authorizationAddress = authorizationServer.address();
      const resourceAddress = resourceServer.address();
      if (
        !authorizationAddress ||
        typeof authorizationAddress === "string" ||
        !resourceAddress ||
        typeof resourceAddress === "string"
      ) {
        throw new Error("Failed to bind OAuth test servers");
      }

      authorizationServerUrl = `http://127.0.0.1:${authorizationAddress.port}`;
      resourceServerUrl = `http://127.0.0.1:${resourceAddress.port}/mcp`;
      resourceMetadataUrl = `http://127.0.0.1:${resourceAddress.port}/oauth-resource`;

      const serverName = "oauth-server-separate-issuer";
      const addResult = await mcpConfigService.addServer(serverName, {
        transport: "http",
        url: resourceServerUrl,
      });
      expect(addResult).toEqual({ success: true, data: undefined });

      await run({ authorizationServerUrl, serverName, getTokenRequest: () => tokenRequest });
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => authorizationServer.close(() => resolve())),
        new Promise<void>((resolve) => resourceServer.close(() => resolve())),
      ]);
    }
  }

  // The first case also proves discovery is reused across start and exchange
  // (separate AS host).
  test.each([
    ["no RFC 9207 support, iss omitted", false, "omit"],
    ["RFC 9207 support, matching iss", true, "match"],
    ["RFC 9207 support, wrong iss", true, "wrong"],
  ] as const)(
    "server callback exchanges the code via the discovered AS (%s)",
    async (_name, issParameterSupported, iss) => {
      await withSeparateIssuerServers(
        { issParameterSupported },
        async ({ authorizationServerUrl, serverName, getTokenRequest }) => {
          const startResult = await service.startServerFlow({
            projectPath,
            serverName,
            redirectUri: "https://xum.example/callback",
          });
          expect(startResult.success).toBe(true);
          if (!startResult.success) {
            throw new Error(startResult.error);
          }

          const callbackResult = await service.handleServerCallbackAndExchange({
            state: startResult.data.flowId,
            code: "test-authorization-code",
            iss:
              iss === "omit"
                ? null
                : iss === "match"
                  ? authorizationServerUrl
                  : "https://attacker.example",
            error: null,
          });

          if (iss === "wrong") {
            expect(callbackResult.success).toBe(false);
            if (callbackResult.success) return;
            expect(callbackResult.error).toContain("Issuer mismatch");
            // The attacker-controlled issuer must never reach the user-visible error.
            expect(callbackResult.error).not.toContain("attacker.example");
            expect(getTokenRequest()).toBeUndefined();
            return;
          }

          expect(callbackResult).toEqual({ success: true, data: undefined });
          expect(getTokenRequest()?.get("code")).toBe("test-authorization-code");
          expect(getTokenRequest()?.get("code_verifier")).toBeTruthy();
        }
      );
    }
  );

  // Callback error fields arrive before the SDK's issuer check, so a mix-up
  // attacker controls them: only standard RFC 6749 codes may reach the UI.
  test.each([
    ["standard code", "access_denied", "MCP OAuth error: access_denied"],
    ["nonstandard code", "<b>call attacker.example</b>", "MCP OAuth error: unknown_error"],
  ] as const)(
    "server callback error shows only a standard error code (%s)",
    async (_name, error, expected) => {
      await withSeparateIssuerServers(
        { issParameterSupported: true },
        async ({ serverName, getTokenRequest }) => {
          const startResult = await service.startServerFlow({
            projectPath,
            serverName,
            redirectUri: "https://xum.example/callback",
          });
          expect(startResult.success).toBe(true);
          if (!startResult.success) {
            throw new Error(startResult.error);
          }

          const callbackResult = await service.handleServerCallbackAndExchange({
            state: startResult.data.flowId,
            code: null,
            iss: "https://attacker.example",
            error,
            errorDescription: "Visit attacker.example to fix your account",
          });

          expect(callbackResult).toEqual({ success: false, error: expected });
          expect(getTokenRequest()).toBeUndefined();
        }
      );
    }
  );

  test("desktop loopback callback forwards RFC 9207 iss to the code exchange", async () => {
    await withSeparateIssuerServers(
      { issParameterSupported: true },
      async ({ authorizationServerUrl, serverName, getTokenRequest }) => {
        const startResult = await service.startDesktopFlow({ projectPath, serverName });
        expect(startResult.success).toBe(true);
        if (!startResult.success) {
          throw new Error(startResult.error);
        }

        const callbackUrl = new URL(startResult.data.redirectUri);
        callbackUrl.searchParams.set("state", startResult.data.flowId);
        callbackUrl.searchParams.set("code", "test-authorization-code");
        callbackUrl.searchParams.set("iss", authorizationServerUrl);
        const response = await fetch(callbackUrl);
        expect(response.status).toBe(200);

        const waitResult = await service.waitForDesktopFlow(startResult.data.flowId, {
          timeoutMs: 5000,
        });
        expect(waitResult).toEqual({ success: true, data: undefined });
        expect(getTokenRequest()?.get("code")).toBe("test-authorization-code");
      }
    );
  });

  test("preserves trailing slashes for OAuth discovery under a base path", async () => {
    let baseUrl = "";
    let resourceMetadataUrl = "";
    let authorizationServerBaseUrl = "";
    const seenPaths: string[] = [];

    const server = createServer((req, res) => {
      void (async () => {
        const pathname = (req.url ?? "/").split("?")[0];
        seenPaths.push(pathname);

        if (pathname === "/.well-known/oauth-authorization-server") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              // RFC 8414 canonical issuer: no trailing slash at the root.
              // The MCP SDK strictly validates metadata issuer identity.
              issuer: new URL(authorizationServerBaseUrl).origin,
              authorization_endpoint: `${authorizationServerBaseUrl}authorize`,
              token_endpoint: `${authorizationServerBaseUrl}token`,
              registration_endpoint: `${authorizationServerBaseUrl}register`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
            })
          );
          return;
        }

        if (pathname === "/register") {
          let raw = "";
          for await (const chunk of req) {
            raw += Buffer.from(chunk as Uint8Array).toString("utf-8");
          }

          const clientMetadata = JSON.parse(raw) as Record<string, unknown>;

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ...clientMetadata,
              client_id: "test-client-id",
            })
          );
          return;
        }

        if (pathname === "/mcp/.well-known/oauth-protected-resource") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              resource: baseUrl,
              authorization_servers: [authorizationServerBaseUrl],
            })
          );
          return;
        }

        if (pathname === "/mcp/") {
          // Default: act like an MCP server requiring OAuth.
          res.statusCode = 401;
          res.setHeader(
            "WWW-Authenticate",
            `Bearer scope="mcp.read" resource_metadata="${resourceMetadataUrl}"`
          );
          res.end("Unauthorized");
          return;
        }

        // Anything outside of the configured /mcp/ base path should not be used.
        res.statusCode = 404;
        res.end("Not found");
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to bind OAuth test server");
      }

      authorizationServerBaseUrl = `http://127.0.0.1:${address.port}/`;
      baseUrl = `${authorizationServerBaseUrl}mcp/`;
      resourceMetadataUrl = `${baseUrl}.well-known/oauth-protected-resource`;

      const serverName = "oauth-server-trailing-slash";

      const addResult = await mcpConfigService.addServer(serverName, {
        transport: "http",
        url: baseUrl,
      });
      expect(addResult).toEqual({ success: true, data: undefined });

      const startResult = await service.startDesktopFlow({ projectPath, serverName });
      expect(startResult.success).toBe(true);
      if (!startResult.success) {
        throw new Error(startResult.error);
      }

      const authorizeUrl = new URL(startResult.data.authorizeUrl);
      expect(authorizeUrl.searchParams.get("resource")).toBe(baseUrl);

      // Ensure we hit the configured /mcp/ path (trailing slash required) and its resource_metadata.
      expect(seenPaths).toContain("/mcp/");
      expect(seenPaths).toContain("/mcp/.well-known/oauth-protected-resource");

      // Stored credentials should continue to use a normalized URL for keying.
      const storeRaw = await fs.readFile(getStoreFilePath(xumHome), "utf-8");
      const serverUrlKey = baseUrl.slice(0, -1);
      expect(JSON.parse(storeRaw)).toMatchObject({
        version: 2,
        entries: {
          [serverUrlKey]: {
            serverUrl: serverUrlKey,
          },
        },
      });

      // Clean up the loopback listener (no callback will occur during this test).
      await service.cancelDesktopFlow(startResult.data.flowId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("resolveOAuthScope", () => {
  async function startMetadataServer(
    body: unknown
  ): Promise<{ url: URL; close: () => Promise<void> }> {
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to bind metadata server");
    }
    return {
      url: new URL(`http://127.0.0.1:${address.port}/.well-known/oauth-protected-resource`),
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  test("uses the challenge scope when present", async () => {
    expect(await resolveOAuthScope({ raw: "", scope: "mcp.read" })).toBe("mcp.read");
  });

  test("falls back to all advertised PRM scopes when the challenge omits scope", async () => {
    // Carta advertises read_* and readwrite_* scopes but omits scope= from its
    // 401. Cap-table reads require the readwrite_* scopes, so request every
    // advertised scope rather than dropping readwrite_* as redundant.
    const metadata = await startMetadataServer({
      scopes_supported: ["openid", "cuid", "read_mcp_companies", "readwrite_mcp_companies"],
    });
    try {
      expect(await resolveOAuthScope({ raw: "", resourceMetadataUrl: metadata.url })).toBe(
        "openid cuid read_mcp_companies readwrite_mcp_companies"
      );
    } finally {
      await metadata.close();
    }
  });

  /** A 127.0.0.1 server that records each request path and lets `respond` answer it. */
  async function startRecordingServer(respond: (path: string, res: ServerResponse) => void) {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      respond(req.url ?? "", res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to bind recording server");
    }
    return {
      origin: `http://127.0.0.1:${address.port}`,
      paths,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  function redirectTo(res: ServerResponse, location: string): void {
    res.writeHead(302, { Location: location });
    res.end();
  }

  test("does not follow a PRM redirect to another origin", async () => {
    const otherOrigin = await startRecordingServer((_path, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ scopes_supported: ["other.origin.scope"] }));
    });
    const resourceServer = await startRecordingServer((_path, res) =>
      redirectTo(res, `${otherOrigin.origin}/prm`)
    );
    try {
      expect(
        await resolveOAuthScope({
          raw: "",
          resourceMetadataUrl: new URL(`${resourceServer.origin}/prm`),
        })
      ).toBeUndefined();
      expect(resourceServer.paths).toEqual(["/prm"]);
      expect(otherOrigin.paths).toEqual([]);
    } finally {
      await resourceServer.close();
      await otherOrigin.close();
    }
  });

  test("follows a same-origin PRM redirect, resolving a relative Location", async () => {
    const resourceServer = await startRecordingServer((path, res) => {
      if (path === "/prm") {
        redirectTo(res, "/prm/");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ scopes_supported: ["mcp.read"] }));
    });
    try {
      expect(
        await resolveOAuthScope({
          raw: "",
          resourceMetadataUrl: new URL(`${resourceServer.origin}/prm`),
        })
      ).toBe("mcp.read");
      expect(resourceServer.paths).toEqual(["/prm", "/prm/"]);
    } finally {
      await resourceServer.close();
    }
  });

  test("returns undefined when PRM advertises no scopes", async () => {
    const metadata = await startMetadataServer({ resource: "https://example.com" });
    try {
      expect(
        await resolveOAuthScope({ raw: "", resourceMetadataUrl: metadata.url })
      ).toBeUndefined();
    } finally {
      await metadata.close();
    }
  });
});
