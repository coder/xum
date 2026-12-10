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
 * - A token resolves the tools its workspace's latest turn attempt published, so a workspace keeps
 *   one tool map alive, not one per bash call. A turn of another agent ends that: a process an
 *   explore turn left running must not call the tools of a later exec turn.
 * - Operations: `list`, `describe` and `call` serve the turn's bridged tools (bridgedTools.ts).
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool } from "ai";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import type {
  BridgeErrorBody,
  BridgedToolCallRequest,
  BridgedToolSummary,
} from "@/common/types/xumToolBridge";
import { getErrorMessage } from "@/common/utils/errors";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { log } from "@/node/services/log";
import {
  bridgedTool,
  bridgedToolDescription,
  bridgedToolNames,
  callBridgedTool,
  describeBridgedTool,
  parseBridgedInput,
} from "./bridgedTools";
import { ensureXumShim, type XumCliLaunch, type XumShim } from "./shim";
import {
  AnotherAgentsTools,
  BridgeTokenRegistry,
  type BridgeCall,
  type BridgeCallInput,
  type BridgeGeneration,
} from "./tokenRegistry";

export type BridgeOp = (request: {
  call: BridgeCall;
  input: unknown;
  signal: AbortSignal;
}) => Promise<unknown>;

/** A refused request: its HTTP status and the `error` body the CLI reads. */
export class BridgeRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: Omit<BridgeErrorBody, "message"> = {}
  ) {
    super(message);
  }
}

/** The tool `name` of the request's turn, if `xum tool` serves it. */
function requestedTool(call: BridgeCall, input: unknown): { name: string; tool: Tool } {
  const name = isPlainObject(input) ? input.name : undefined;
  if (typeof name !== "string") throw new BridgeRefusal(400, "the request names no tool");
  const tool = bridgedTool(call.turnTools(), name);
  if (tool === undefined) {
    throw new BridgeRefusal(404, `no tool named ${name} here; run \`xum tool list\``, {
      kind: "unknown_tool",
    });
  }
  return { name, tool };
}

export const BRIDGE_OPS: Readonly<Record<string, BridgeOp>> = {
  whoami: ({ call }) =>
    Promise.resolve({
      workspaceId: call.workspaceId,
      toolCallId: call.toolCallId,
      messageId: call.messageId,
    }),
  list: ({ call }) => {
    const tools = call.turnTools();
    const rows: BridgedToolSummary[] = bridgedToolNames(tools).map((name) => ({
      name,
      summary: summaryOf(bridgedToolDescription(tools[name])),
    }));
    return Promise.resolve(rows);
  },
  describe: ({ call, input }) => {
    const { name, tool } = requestedTool(call, input);
    return describeBridgedTool(name, tool);
  },
  call: async ({ call, input, signal }) => {
    const { name, tool } = requestedTool(call, input);
    const request = input as Partial<BridgedToolCallRequest>;
    const format = request.output === "json" ? "json" : "text";
    const parsed = await parseBridgedInput(tool, request.input);
    if (!parsed.ok) {
      throw new BridgeRefusal(422, `invalid input for ${name}`, {
        kind: "invalid_input",
        issues: parsed.issues,
      });
    }
    return callBridgedTool({ name, tool, input: parsed.value, format, signal });
  },
};

const MAX_SUMMARY_CHARS = 120;

/** The description's first sentence, cut at a word to keep `list` one short line per tool. */
function summaryOf(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  if (sentence.length <= MAX_SUMMARY_CHARS) return sentence;
  const cut = sentence.slice(0, MAX_SUMMARY_CHARS - 3);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 1))}...`;
}

const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const REQUEST_PATH = /^\/workspaces\/([^/?#]+)\/([a-z_]+)$/;

/** What one bash call gets from the bridge. */
export interface BashCallBridgeGrant {
  readonly env: Readonly<Record<string, string>>;
  /** Goes first on PATH: it holds the `xum` shim. */
  readonly pathDir: string;
  readonly sandboxReadPaths: readonly string[];
  /** The call's command now runs as this background process. */
  readonly bindProcess: (processId: string) => void;
}

/** The bridge as one turn attempt's bash tool sees it. */
export interface BashCallBridge {
  /** Mints the call's token; null when the bridge cannot serve (the listener or shim failed). */
  openCall(toolCallId: string): Promise<BashCallBridgeGrant | null>;
}

export interface XumToolBridgeTurn {
  workspaceId: string;
  messageId: string;
  /** The turn's agent: its tokens resolve only tools that a turn of this agent published. */
  agentId: string;
}

/** The bridge as one turn attempt sees it. */
export interface TurnBridge {
  readonly bash: BashCallBridge;
  /** The tools the attempt sends the model; every live token of the workspace resolves them. */
  readonly publishTools: (tools: Readonly<Record<string, Tool>>) => void;
}

export interface XumToolBridgeServiceOptions {
  /** This process's Xum home; the shim goes under it. */
  xumHome: string;
  /** Null: this process cannot start its own CLI, so bash gets no bridge. */
  cliLaunch: XumCliLaunch | null;
  /** The operations a token may call; BRIDGE_OPS by default. */
  ops?: Readonly<Record<string, BridgeOp>>;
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

/** The workspace and operation a request names, after the transport checks. */
function requestTarget(req: http.IncomingMessage): { workspaceId: string; op: string } {
  // DNS rebinding: a page whose name now points at 127.0.0.1 still sends its own Host. A page
  // that addresses 127.0.0.1 directly cannot send the Authorization header without a preflight,
  // which the bridge never answers.
  if (req.headers.host !== `127.0.0.1:${String(req.socket.localPort)}`) {
    throw new BridgeRefusal(403, "wrong host");
  }
  if (req.method !== "POST") throw new BridgeRefusal(405, "bridge requests are POSTs");
  const match = REQUEST_PATH.exec(req.url ?? "");
  try {
    if (match !== null) return { workspaceId: decodeURIComponent(match[1]), op: match[2] };
  } catch {
    // A malformed escape names no workspace.
  }
  throw new BridgeRefusal(404, "not a bridge path");
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const authorization = req.headers.authorization;
  return authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
}

export class XumToolBridgeService {
  private readonly tokens = new BridgeTokenRegistry();
  private listening: Promise<number> | undefined;
  private server: http.Server | undefined;
  private shim: Promise<XumShim> | undefined;
  private stopped = false;
  private readonly ops: ReadonlyMap<string, BridgeOp>;

  constructor(private readonly options: XumToolBridgeServiceOptions) {
    this.ops = new Map(Object.entries(options.ops ?? BRIDGE_OPS));
  }

  forTurn(turn: XumToolBridgeTurn): TurnBridge {
    // A Stop or archive revokes while the turn may still run bash calls: they get no token.
    const generation = this.tokens.generationOf(turn.workspaceId);
    return {
      bash: { openCall: (toolCallId) => this.openCall({ ...turn, toolCallId }, generation) },
      publishTools: (tools) => {
        generation.published = { agentId: turn.agentId, tools };
      },
    };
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

  private async openCall(
    input: BridgeCallInput,
    generation: BridgeGeneration
  ): Promise<BashCallBridgeGrant | null> {
    const launch = this.options.cliLaunch;
    if (this.stopped || launch === null) return null;
    let port: number;
    let shim: XumShim;
    try {
      [port, shim] = await Promise.all([this.ensureListening(), this.ensureShim(launch)]);
    } catch (error) {
      if (this.stopped) return null;
      log.warn("[xum-tool-bridge] unavailable; the bash call runs without `xum tool`", {
        workspaceId: input.workspaceId,
        error: getErrorMessage(error),
      });
      return null;
    }
    const minted = this.stopped ? undefined : this.tokens.mint(input, generation);
    if (minted === undefined) return null;
    const { token } = minted;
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
        const body: BridgeErrorBody = { message: error.message, ...error.details };
        send(res, error.status, { ok: false, error: body });
        return;
      }
      if (error instanceof AnotherAgentsTools) {
        send(res, 409, { ok: false, error: { message: error.message } });
        return;
      }
      send(res, 500, { ok: false, error: { message: getErrorMessage(error) } });
    }
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
    const target = requestTarget(req);
    const call = this.tokens.resolve(bearerToken(req), target.workspaceId);
    if (call === undefined) {
      throw new BridgeRefusal(
        401,
        "the bridge refused this token: a Stop or Terminate revoked it, or it belongs to another workspace"
      );
    }
    const op = this.ops.get(target.op);
    if (op === undefined) throw new BridgeRefusal(404, `unknown bridge operation: ${target.op}`);
    // Before the body is read: a CLI that dies while it sends must abort the operation too.
    const disconnected = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) disconnected.abort();
    });
    const input = await readJsonBody(req);
    const result = await op({
      call,
      input,
      signal: AbortSignal.any([disconnected.signal, call.revoked]),
    });
    if (call.revoked.aborted) throw new BridgeRefusal(401, "the token was revoked during the call");
    return result;
  }
}
