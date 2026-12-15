import { describe, expect, it } from "bun:test";
import { createServer } from "http";
import { SdkError } from "@modelcontextprotocol/client";
import Ajv from "ajv";

import { createMCPClient, declaredToolInputSchema } from "./mcpClient";

const ajv = new Ajv({ strict: false });
const accepts = (schema: unknown, value: unknown): boolean => ajv.validate(schema as object, value);

describe("declaredToolInputSchema", () => {
  it("forbids undeclared arguments when the server sends no additionalProperties", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      properties: { a: { type: "string" } },
    });

    expect(accepts(schema, { a: "x" })).toBe(true);
    expect(accepts(schema, { a: "x", b: 1 })).toBe(false);
  });

  it("keeps a server-declared additionalProperties for map-style arguments", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      additionalProperties: { type: "string" },
    });

    expect(accepts(schema, { HOME: "/root" })).toBe(true);
    expect(accepts(schema, { HOME: 1 })).toBe(false);
  });

  it("accepts the keys an allOf branch declares (zod's .and())", () => {
    const schema = declaredToolInputSchema({
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ properties: { b: { type: "string" } }, required: ["b"] }],
    });

    expect(accepts(schema, { a: "x", b: "y" })).toBe(true);
  });

  it.each([
    [
      "a root anyOf branch (a zod discriminated union)",
      {
        anyOf: [
          { properties: { kind: { const: "a" }, a: { type: "string" } }, required: ["kind", "a"] },
          { properties: { kind: { const: "b" } }, required: ["kind"] },
        ],
      },
      { kind: "a", a: "x" },
    ],
    [
      "a nested anyOf in a root oneOf branch",
      { oneOf: [{ anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }] }] },
      { a: "x" },
    ],
    [
      "a nested anyOf in a root allOf branch",
      { allOf: [{ anyOf: [{ properties: { a: { type: "string" } }, required: ["a"] }] }] },
      { a: "x" },
    ],
  ])("accepts the keys %s declares", (_name, composition, value) => {
    const schema = declaredToolInputSchema({ type: "object", ...composition });

    expect(accepts(schema, value)).toBe(true);
  });

  it.each([
    ["requires", { anyOf: [{ required: ["b"] }] }, { b: 1 }],
    ["pins with a const", { anyOf: [{ const: { b: 1 } }] }, { b: 1 }],
  ])(
    "accepts a key the root does not declare when a root branch %s it",
    (_how, composition, value) => {
      const schema = declaredToolInputSchema({ type: "object", properties: {}, ...composition });

      expect(accepts(schema, value)).toBe(true);
    }
  );
});

/** What createMCPClient(...).tools() gives for a Streamable HTTP server that lists `tools`. */
async function loadListing(tools: unknown[]): Promise<{ loaded: string[] } | { threw: unknown }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const message = JSON.parse(body || "{}") as { id?: number; method?: string };
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "listing", version: "1.0.0" },
            }
          : { tools };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind");
  const client = await createMCPClient({
    transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp` },
    prior: { kind: "legacy" },
  });
  try {
    return await client.tools().then(
      (loaded) => ({ loaded: Object.keys(loaded) }),
      (error: unknown) => ({ threw: error })
    );
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("createMCPClient tools() and a tool's inputSchema", () => {
  // declaredToolInputSchema takes a required schema: the SDK must refuse a tool without one first.
  it("refuses a listing that holds a tool without inputSchema, and loads one that does not", async () => {
    const typed = { name: "typed", inputSchema: { type: "object" } };
    const bare = await loadListing([{ name: "bare" }, typed]);
    expect("threw" in bare && bare.threw).toBeInstanceOf(SdkError);
    expect(await loadListing([typed])).toEqual({ loaded: ["typed"] });
  });
});
