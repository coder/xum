import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import * as path from "node:path";
import { RPCHandler } from "@orpc/server/node";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { XUM_TOOL_CALL_ID_ENV } from "@/common/constants/xumToolBridge";
import type { BridgeAnswer } from "@/common/types/xumToolBridge";
import type { WorkspaceCliContext } from "@/node/orpc/workspaceCli";
import { workspaceToolProcedure } from "@/node/orpc/workspaceTool";
import type { BashCallBridgeGrant, XumToolBridgeService } from "./xumToolBridgeService";

/** Real RPC wire and CLI binding file. Stub the issuer and authentication, not the tool route. */
export function serveTestTools(tools: XumToolBridgeService, home: string, expiry?: () => number) {
  const toolHandoffs: WorkspaceCliContext["toolHandoffs"] = new Map();
  const handler = new RPCHandler({ workspaceCli: { tool: workspaceToolProcedure } });
  const instanceId = randomUUID();
  const origins = new Map<string, WorkspaceCliContext["origin"]>();
  const access = new AbortController();
  const server = createServer((request, response) => {
    if (request.url === "/version") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ workspaceCliInstanceId: instanceId }));
      return;
    }
    const origin = origins.get(request.headers.authorization ?? "") ?? { kind: "person" };
    const context = {
      origin,
      tools,
      toolHandoffs,
      expiresAt: expiry?.(),
      accessSignal: access.signal,
      assertActive: () => access.signal.throwIfAborted(),
    } satisfies Pick<
      WorkspaceCliContext,
      "origin" | "tools" | "assertActive" | "accessSignal" | "expiresAt" | "toolHandoffs"
    >;
    handler
      .handle(request, response, { prefix: "/orpc", context: context as WorkspaceCliContext })
      .then(({ matched }) => {
        if (!matched) response.writeHead(404).end();
      })
      .catch(() => response.destroy());
  });
  const endpoint = new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a test server");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  tools.setWorkspaceEnvironment(async (workspaceId) => {
    const baseUrl = await endpoint;
    await fs.mkdir(home, { recursive: true });
    const root = await fs.realpath(home);
    const generation = randomUUID();
    const token = randomUUID();
    origins.set(`Bearer ${token}`, { kind: "workspace", workspaceId, generation });
    const file = path.join(root, `binding-${generation}.json`);
    await fs.writeFile(
      file,
      JSON.stringify({
        root,
        workspaceId,
        generation,
        token,
        baseUrl,
        instanceId,
        installationId: randomUUID(),
      }),
      { mode: 0o600 }
    );
    return {
      XUM_ROOT: root,
      MUX_ROOT: root,
      XUM_WORKSPACE_ROOT: root,
      XUM_WORKSPACE_ID: workspaceId,
      XUM_SERVER_AUTH_TOKEN_FILE: file,
    };
  });
  return {
    access,
    endpoint,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function callTestTool(
  grant: BashCallBridgeGrant,
  op: "whoami" | "list" | "describe" | "call",
  input: unknown = {},
  onNotice?: (notice: string) => void,
  signal?: AbortSignal
): Promise<BridgeAnswer> {
  const binding = JSON.parse(await fs.readFile(grant.env.XUM_SERVER_AUTH_TOKEN_FILE, "utf8")) as {
    baseUrl: string;
    token: string;
  };
  const client: RouterClient<{ workspaceCli: { tool: typeof workspaceToolProcedure } }> =
    createORPCClient(
      new RPCLink({
        url: "/orpc",
        origin: binding.baseUrl,
        headers: { authorization: `Bearer ${binding.token}` },
      })
    );
  const events = await client.workspaceCli.tool(
    { traceId: grant.env[XUM_TOOL_CALL_ID_ENV], op, input },
    { signal }
  );
  for await (const event of events) {
    if ("notice" in event) onNotice?.(event.notice);
    else if ("ok" in event) return event;
  }
  throw new Error("missing tool answer");
}
