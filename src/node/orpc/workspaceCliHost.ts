import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { RPCHandler } from "@orpc/server/node";
import { WorkspaceBindings } from "@/node/services/workspaceBindings";
import { CliReceipts, type CliServices, type CliRequestRecord } from "@/node/services/cliReceipts";
import { readCliAnswer } from "@/node/services/cliSend";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import type { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import type { ServerService } from "@/node/services/serverService";
import { AsyncMutex } from "@/node/utils/concurrency/asyncMutex";
import { extractBearerToken, safeEq } from "./authMiddleware";
import { workspaceCliRouter } from "./workspaceCli";

async function recover(services: CliServices, row: CliRequestRecord) {
  const { receipt, pending, origin, messageId } = row;
  if (!pending || !receipt) return;
  const { workspaceId, requestId } = receipt;
  const workspace = findWorkspaceEntry(
    services.config.loadConfigOrDefault(),
    workspaceId
  )?.workspace;
  if (!workspace)
    return { workspaceId, requestId, state: "gone" as const, error: "Workspace no longer exists." };
  if (workspace.taskCli?.requestIds.includes(requestId)) return receipt;
  const answer = await readCliAnswer(
    services,
    { ...pending.input, workspaceId },
    origin,
    messageId
  );
  if (answer !== undefined) return { workspaceId, requestId, state: "completed" as const, answer };
  return undefined;
}

/** The only RPC surface a workspace proof can enter. In particular, it is not
 * a second kind of admin credential for the app router. */
export class WorkspaceCliHost {
  readonly bindings: WorkspaceBindings;
  readonly receipts: CliReceipts;
  private readonly handler = new RPCHandler({ workspaceCli: workspaceCliRouter });
  private readonly endpoints = new AsyncMutex();
  private readonly shutdown = new AbortController();
  private privateServer?: Server;
  private endpoint?: string;
  constructor(
    private readonly services: CliServices,
    private readonly tools: XumToolBridgeService,
    private readonly serverService?: ServerService
  ) {
    this.bindings = new WorkspaceBindings(services.config);
    this.receipts = new CliReceipts(services.config.rootDir, (row) => recover(services, row));
    services.taskService.setCliReceiptCallbacks({
      started: (requestId, workspaceId) => this.receipts.started(requestId, workspaceId),
      finish: (outcome) => this.receipts.finish(outcome),
    });
    tools.setWorkspaceEnvironment(async (id) => {
      if (!this.endpoint) await this.ensurePrivateEndpoint();
      return this.bindings.envFor(id);
    });
  }

  async attach(baseUrl: string) {
    await using _lock = await this.endpoints.acquire();
    // A server bound only to a network interface is not a safe address for a workspace proof.
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) {
      await this.startPrivateEndpoint();
      return;
    }
    await this.bindings.setEndpoint(baseUrl);
    this.endpoint = baseUrl;
    this.closePrivateEndpoint();
  }

  private async ensurePrivateEndpoint() {
    await using _lock = await this.endpoints.acquire();
    if (!this.endpoint) await this.startPrivateEndpoint();
  }

  // Standalone and desktop with no public API still use the same RPC handler.
  // Never create a lockfile for public discovery or accept a user bootstrap here.
  private async startPrivateEndpoint() {
    if (this.privateServer) return;
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/version") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ workspaceCliInstanceId: this.bindings.instanceId }));
        return;
      }
      this.handle(req, res, "/orpc").catch(() => res.destroy());
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      server.unref();
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Cannot bind workspace API");
      const baseUrl = `http://127.0.0.1:${address.port}`;
      await this.bindings.setEndpoint(baseUrl);
      this.privateServer = server;
      this.endpoint = baseUrl;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    prefix: `/${string}`,
    userProof?: string
  ) {
    const proof = extractBearerToken(req.headers.authorization);
    const person =
      userProof === ""
        ? req.headers.authorization == null
        : Boolean(proof && userProof && safeEq(proof, userProof));
    const lease = proof && !person ? await this.bindings.authenticate(proof) : undefined;
    if (!person && !lease) {
      res.writeHead(401).end();
      return;
    }
    const disconnected = new AbortController();
    const close = () => disconnected.abort();
    res.once("close", close);
    try {
      if (res.destroyed) return;
      const accessSignal = AbortSignal.any([
        disconnected.signal,
        this.shutdown.signal,
        ...(lease ? [lease.signal] : []),
      ]);
      const assertActive = lease?.assertActive ?? (() => accessSignal.throwIfAborted());
      assertActive();
      const { matched } = await this.handler.handle(req, res, {
        prefix,
        context: {
          origin: lease?.origin ?? { kind: "person" },
          accessSignal,
          assertActive,
          services: this.services,
          tools: this.tools,
          receipts: this.receipts,
          serverService: this.serverService,
          persistent: this.serverService != null,
        },
      });
      if (!matched) res.writeHead(404).end();
    } finally {
      res.off("close", close);
      close();
      lease?.dispose();
    }
  }

  private closePrivateEndpoint() {
    this.privateServer?.close();
    this.privateServer?.closeAllConnections();
    this.privateServer = undefined;
  }
  async stop() {
    this.shutdown.abort();
    await using _lock = await this.endpoints.acquire();
    this.closePrivateEndpoint();
    await this.bindings.stop();
  }
}
