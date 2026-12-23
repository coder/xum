import { createInterface } from "node:readline";

/**
 * Each call answers with the arguments it received, so a test sees what reached the server. Raw
 * JSON-RPC on purpose (see identity-server.ts).
 */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/2HrL5wAAAABJRU5ErkJggg==";

const TOOLS = [
  {
    name: "search",
    description: "Search the fixture notes. Answers with the arguments it got.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to find." },
        limit: { type: "integer", minimum: 1, description: "Most results." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Only notes with these tags.",
        },
        exact: { type: "boolean", description: "Match the whole query." },
        filter: {
          type: "object",
          properties: { author: { type: "string" } },
          description: "Field filters.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "labels",
    description: "Set labels (draft-07 schema, map-style).",
    inputSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { labels: { type: "object", additionalProperties: { type: "string" } } },
      required: ["labels"],
    },
  },
  {
    name: "match",
    description: "Match a word (a backtracking pattern).",
    inputSchema: {
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$", not: { pattern: "^b$" } } },
      required: ["word"],
    },
  },
  {
    name: "explode",
    description: "Always fails with an MCP error result.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "snapshot",
    description: "Returns a 1x1 PNG.",
    inputSchema: {
      type: "object",
      properties: {
        views: { type: "integer", minimum: 1, maximum: 3, description: "How many PNGs (1)." },
        fail: { type: "boolean", description: "Answer as an MCP error result with the PNGs." },
      },
    },
  },
];

function callResult(name: string, args: unknown): Record<string, unknown> {
  if (name === "explode")
    return { isError: true, content: [{ type: "text", text: "explode: it blew up" }] };
  if (name === "snapshot") {
    const { views = 1, fail = false } = (args ?? {}) as { views?: number; fail?: boolean };
    const image = { type: "image", data: PNG_1X1, mimeType: "image/png" };
    return {
      ...(fail ? { isError: true } : {}),
      content: [
        { type: "text", text: fail ? "snapshot: the view failed to render" : "a snapshot" },
        ...Array.from({ length: views }, () => image),
      ],
    };
  }
  return {
    content: [{ type: "text", text: `${name} got ${JSON.stringify(args)}` }],
    structuredContent: { received: args },
  };
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  const request = JSON.parse(line) as {
    id?: string | number;
    method: string;
    params?: { name?: string; arguments?: unknown };
  };
  if (request.id === undefined) return;
  let result: Record<string, unknown> | undefined;
  switch (request.method) {
    case "initialize":
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "bridge-fixture", version: "1" },
      };
      break;
    case "tools/list":
      result = { tools: TOOLS };
      break;
    case "tools/call":
      result = callResult(request.params?.name ?? "", request.params?.arguments);
      break;
    case "ping":
      result = {};
      break;
  }
  const envelope =
    result === undefined ? { error: { code: -32601, message: "Method not found" } } : { result };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...envelope }) + "\n");
});
