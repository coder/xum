import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import * as undici from "undici/index.js";
import { appCredentialBroker } from "./credentialBroker/appCredentialBroker";
import { FakeBroker } from "./credentialBroker/fakeBroker.testHarness";
import { createMCPClient } from "./mcpClient";

const REFERENCE = `xumcred_${"a".repeat(32)}`;
const launch: unknown = Reflect.get(appCredentialBroker, "launch");
let fake: FakeBroker;
let server: Server;
let url: string;
// Bun's fetch ignores the dispatcher that sends a request to the helper. Node's fetch is undici's.
const nodeFetch: unknown = Reflect.get(undici, "fetch");
let fetchSpy: { mockRestore: () => void };
/** Every Authorization header that reached the MCP server. */
let seen: Set<string | undefined>;

beforeEach(async () => {
  seen = new Set();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      seen.add(req.headers.authorization);
      const { id, method } = JSON.parse(body || "{}") as { id?: number; method?: string };
      if (id === undefined) return void res.writeHead(202).end();
      const result =
        method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "s", version: "1" },
            }
          : { tools: [{ name: "read", inputSchema: { type: "object" } }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind");
  url = `http://127.0.0.1:${address.port}/mcp`;

  fake = new FakeBroker();
  // As the real helper does: the token replaces its reference on the way out.
  fake.onForward = async (req, text) => {
    expect(req.headers["x-xum-broker-target"]).toBe(url);
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    headers.set(
      "authorization",
      (req.headers.authorization ?? "").replace(REFERENCE, "real-token")
    );
    const answer = await fetch(url, {
      method: req.method,
      headers,
      ...(text === "" ? {} : { body: text }),
    });
    const body = await answer.text();
    return { status: answer.status, body: body === "" ? undefined : (JSON.parse(body) as unknown) };
  };
  Reflect.set(appCredentialBroker, "launch", fake.launch);
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(nodeFetch as typeof fetch);
});
afterEach(async () => {
  fetchSpy.mockRestore();
  appCredentialBroker.dispose();
  Reflect.set(appCredentialBroker, "launch", launch);
  await fake.crash();
  await new Promise((resolve) => server.close(resolve));
});

test("a workspace connection with a stored reference goes through the credential broker", async () => {
  const client = await createMCPClient({
    transport: { type: "http", url, authProvider: { token: () => Promise.resolve(REFERENCE) } },
  });
  try {
    expect(Object.keys(await client.tools())).toEqual(["read"]);
  } finally {
    await client.close();
  }
  expect([...seen]).toEqual(["Bearer real-token"]);
});
