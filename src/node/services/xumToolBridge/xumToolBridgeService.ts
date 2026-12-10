/**
 * The `xum tool` bridge (bash-only experiment): a loopback HTTP listener that a bash call's
 * `xum tool` CLI reaches with the call's own token.
 *
 * Contract:
 * - Each bash call gets a fresh token, valid only on its workspace's URL
 *   (`/workspaces/<workspaceId>/<op>`). Tokens live in memory, so a Xum restart ends them.
 * - Only these end a token (tokenRegistry.ts): a user Stop of the workspace or of an ancestor
 *   that stops it, Terminate of its background process in the banner, and the workspace or this
 *   process stopping. The script exiting ends nothing: what it left running keeps the bridge.
 * - The listener starts on the first token, on 127.0.0.1 and a random port, and never keeps a
 *   CLI process alive by itself.
 * - An operation gets an AbortSignal that fires when the CLI's connection closes (the CLI
 *   process died) or the token is revoked.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool } from "ai";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { ensureXumShim, type XumCliLaunch, type XumShim } from "./shim";
import { BridgeTokenRegistry, type BridgeCall, type BridgeCallInput } from "./tokenRegistry";

export type BridgeOp = (request: {
  call: BridgeCall;
  input: unknown;
  signal: AbortSignal;
}) => Promise<unknown>;

export const BRIDGE_OPS: Readonly<Record<string, BridgeOp>> = {
  whoami: ({ call }) =>
    Promise.resolve({
      workspaceId: call.workspaceId,
      toolCallId: call.toolCallId,
      messageId: call.messageId,
    }),
};

const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const REQUEST_PATH = /^\/workspaces\/([^/?#]+)\/([a-z_]+)$/;

/** What one bash call gets from the bridge. */
export interface BashCallBridgeGrant {
  readonly env: Readonly<Record<string, string>>;
  /** Goes first on PATH: it holds the `xum` shim. */
  readonly pathDir: string;
  readonly sandboxReadPaths: readonly string[];
  /** The call's command now runs as this background process. */
  bindProcess(processId: string): void;
}

/** The bridge as one turn attempt's bash tool sees it. */
export interface BashCallBridge {
  /** Mints the call's token; null when the bridge cannot serve (the listener or shim failed). */
  openCall(toolCallId: string): Promise<BashCallBridgeGrant | null>;
}

export interface XumToolBridgeTurn {
  workspaceId: string;
  messageId: string;
  turnTools: () => Readonly<Record<string, Tool>>;
}

export interface XumToolBridgeServiceOptions {
  /** This process's Xum home; the shim goes under it. */
  xumHome: string;
  /** Null: this process cannot start its own CLI, so bash gets no bridge. */
  cliLaunch: XumCliLaunch | null;
  /** The operations a token may call; BRIDGE_OPS by default. */
  ops?: Readonly<Record<string, BridgeOp>>;
}

class BridgeRefusal extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REQUEST_BODY_BYTES) throw new BridgeRefusal(413, "request body too large");
    chunks.push(buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new BridgeRefusal(400, "request body is not JSON");
  }
}

export class XumToolBridgeService {
  private readonly tokens = new BridgeTokenRegistry();
  private listening: Promise<number> | undefined;
  private server: http.Server | undefined;
  private shim: Promise<XumShim> | undefined;
  private stopped = false;

  constructor(private readonly options: XumToolBridgeServiceOptions) {}

  forTurn(turn: XumToolBridgeTurn): BashCallBridge {
    return { openCall: (toolCallId) => this.openCall({ ...turn, toolCallId }) };
  }

  revokeWorkspace(workspaceId: string): void {
    this.tokens.revokeWorkspace(workspaceId);
  }

  revokeProcess(workspaceId: string, processId: string): void {
    this.tokens.revokeProcess(workspaceId, processId);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.tokens.revokeAll();
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async openCall(input: BridgeCallInput): Promise<BashCallBridgeGrant | null> {
    const launch = this.options.cliLaunch;
    if (this.stopped || launch === null) return null;
    let port: number;
    let shim: XumShim;
    try {
      [port, shim] = await Promise.all([this.ensureListening(), this.ensureShim(launch)]);
    } catch (error) {
      log.warn("[xum-tool-bridge] unavailable; the bash call runs without `xum tool`", {
        workspaceId: input.workspaceId,
        error: getErrorMessage(error),
      });
      return null;
    }
    if (this.stopped) return null;
    const { token } = this.tokens.mint(input);
    return {
      env: {
        [XUM_TOOL_URL_ENV]: `http://127.0.0.1:${port}/workspaces/${encodeURIComponent(input.workspaceId)}`,
        [XUM_TOOL_TOKEN_ENV]: token,
      },
      pathDir: shim.dir,
      sandboxReadPaths: shim.readPaths,
      bindProcess: (processId) => this.tokens.bindProcess(token, processId),
    };
  }

  private ensureShim(launch: XumCliLaunch): Promise<XumShim> {
    this.shim ??= ensureXumShim(this.options.xumHome, launch).catch((error: unknown) => {
      this.shim = undefined;
      throw error;
    });
    return this.shim;
  }

  private ensureListening(): Promise<number> {
    this.listening ??= this.listen().catch((error: unknown) => {
      this.listening = undefined;
      throw error;
    });
    return this.listening;
  }

  private listen(): Promise<number> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    return new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        // A CLI root (`xum run`) exits when its work ends, not when the listener closes.
        server.unref();
        if (this.stopped) {
          server.close();
          reject(new Error("the bridge stopped while it was starting"));
          return;
        }
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      send(res, 200, { ok: true, result: await this.dispatch(req, res) });
    } catch (error) {
      if (error instanceof BridgeRefusal) {
        send(res, error.status, { ok: false, error: { message: error.message } });
        return;
      }
      send(res, 500, { ok: false, error: { message: getErrorMessage(error) } });
    }
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
    // A page in a browser can send requests to loopback; it cannot make its Host this listener's.
    if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
      throw new BridgeRefusal(403, "wrong host");
    }
    const match = REQUEST_PATH.exec(req.url ?? "");
    if (match === null) throw new BridgeRefusal(404, "not a bridge path");
    if (req.method !== "POST") throw new BridgeRefusal(405, "bridge requests are POSTs");
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    let workspaceId: string;
    try {
      workspaceId = decodeURIComponent(match[1]);
    } catch {
      throw new BridgeRefusal(404, "not a bridge path");
    }
    const call = token === undefined ? undefined : this.tokens.resolve(token, workspaceId);
    if (call === undefined) {
      throw new BridgeRefusal(
        401,
        "the bridge refused this token: a Stop or Terminate revoked it, or it belongs to another workspace"
      );
    }
    const ops = this.options.ops ?? BRIDGE_OPS;
    const op = Object.hasOwn(ops, match[2]) ? ops[match[2]] : undefined;
    if (op === undefined) throw new BridgeRefusal(404, `unknown bridge operation: ${match[2]}`);
    const input = await readJsonBody(req);
    const disconnected = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) disconnected.abort();
    });
    const signal = AbortSignal.any([disconnected.signal, call.revoked]);
    const result = await op({ call, input, signal });
    if (call.revoked.aborted) throw new BridgeRefusal(401, "the token was revoked during the call");
    return result;
  }
}
