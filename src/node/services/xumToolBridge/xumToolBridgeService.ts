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
 */
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool } from "ai";
import {
  XUM_TOOL_NOTICES_MEDIA_TYPE,
  XUM_TOOL_TOKEN_ENV,
  XUM_TOOL_URL_ENV,
} from "@/common/constants/xumToolBridge";
import type {
  BridgeErrorBody,
  BridgedToolCallAnswer,
  BridgedToolCallRequest,
  BridgedToolSummary,
} from "@/common/types/xumToolBridge";
import { isMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
import { getErrorMessage } from "@/common/utils/errors";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { newBridgeCallId } from "@/common/utils/tools/bridgeCalls";
import { stripInternalToolResultFields } from "@/common/utils/tools/internalToolResultFields";
import { isToolContentResult } from "@/common/utils/tools/toolContentResult";
import { getToolOutputUiOnly, stripToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import type { EndedBridgeCallRecord } from "@/common/types/stream";
import { log } from "@/node/services/log";
import { bridgedCallMedia, type BashResultCall } from "@/node/services/tools/bashResultCalls";
import {
  BridgeCallLog,
  type BridgeCallKey,
  type BridgeCallLogDirs,
  type BridgeCallRecord,
  type StartedWork,
} from "./bridgeCallLog";
import { bridgedCallContext } from "./bridgedCall";
import { BridgedHolders } from "./bridgedHolders";
import { BRIDGED_OPEN_WORK_MAX, BridgedOpenWork, openWorkOf } from "./bridgedOpenWork";
import {
  bridgedTool,
  bridgedToolDescription,
  bridgedToolNames,
  callBridgedTool,
  describeBridgedTool,
  parseBridgedInput,
  type BridgedTool,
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
  /** Null when this process keeps no side log (tests). */
  sideLog: BridgeCallLog | null;
  openWork: BridgedOpenWork;
  holders: BridgedHolders;
  /** True once Xum began to stop: a call it cuts then is left open in the side log. */
  stopping: () => boolean;
  /** Prints a line on the CLI's stderr now, if it asked for notices (bridgedCall.ts). */
  notice: (text: string) => void;
}) => Promise<unknown>;

export class BridgeRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: Omit<BridgeErrorBody, "message"> = {}
  ) {
    super(message);
  }
}

/** Takes the call's slots of its workspace's open work (bridgedOpenWork.ts), or refuses it. */
function takeOpenWork(
  openWork: BridgedOpenWork,
  workspaceId: string,
  name: string,
  input: unknown
): () => void {
  const slots = openWorkOf(name, input);
  const release = openWork.take(workspaceId, slots);
  if (release !== undefined) return release;
  throw new BridgeRefusal(
    429,
    `bridged calls in this workspace may keep at most ${BRIDGED_OPEN_WORK_MAX} children and workflow runs open; ${openWork.openIn(workspaceId)} are open and this ${name} call starts ${slots}. Wait for reports, then call again.`
  );
}

function requestedTool(call: BridgeCall, input: unknown): { name: string; tool: BridgedTool } {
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
  call: async ({ call, input, signal, sideLog, openWork, holders, stopping, notice }) => {
    const { name, tool } = requestedTool(call, input);
    if (call.resultTake.closed) refuseAfterResult(name);
    const request = input as Partial<BridgedToolCallRequest>;
    const format = request.output === "json" ? "json" : "text";
    const parsed = await parseBridgedInput(tool, request.input);
    if (!parsed.ok) {
      throw new BridgeRefusal(422, `invalid input for ${name}`, {
        kind: "invalid_input",
        issues: parsed.issues,
      });
    }
    const key: BridgeCallKey = {
      workspaceId: call.workspaceId,
      callId: newBridgeCallId(randomUUID()),
      messageId: call.messageId,
      parentToolCallId: call.toolCallId,
      toolName: name,
    };
    const live = liveRecord(key, parsed.value, [...call.processIds][0] ?? null);
    const release = takeOpenWork(openWork, call.workspaceId, name, parsed.value);
    const holds = holders.open();
    // The slots stay taken until the tool settles: by then what it started reported or was stopped.
    try {
      if (blocks(name, parsed.value)) {
        await sideLog?.start(key, parsed.value, live.processId);
        call.emitLive({ ...live });
      }
      const started = async (work: StartedWork) => {
        if (work.kind === "tasks") holds.add(work.taskIds);
        live.work = work;
        await sideLog?.spawned(key, work);
        call.emitLive({ ...live });
      };
      const { answer, output } = await callBridgedTool({
        name,
        tool,
        input: parsed.value,
        format,
        signal,
        toolCallId: key.callId,
        context: bridgedCallContext({
          started,
          delivered: async () => {
            await sideLog?.delivered(key);
          },
          isHeld: (taskId) => holders.isHeld(taskId),
          answered: holds.drop,
          bashCall: { messageId: key.messageId, toolCallId: key.parentToolCallId },
          processIds: call.processIds,
          notice,
        }),
      });
      const ui_only = getToolOutputUiOnly(output) ?? null;
      // The answer carries the model-only notifications; the side log and the card must not.
      const ended = {
        output: stripInternalToolResultFields(stripToolOutputUiOnly(output)),
        ui_only,
        ok: !answer.isError,
      };
      const record: EndedBridgeCallRecord = { ...live, result: { ...ended, ts: Date.now() } };
      const taken = call.resultTake.add(
        record,
        request.attach === false ? [] : bridgedCallMedia(record)
      );
      // A foreground-only call that ends after bash gave its result had no effect: refused, no row.
      if (taken === undefined) refuseAfterResult(name);
      // A call Xum's own stop cut keeps no end row: the next start finds it open and tells its
      // workspace which children lost the call that held their output (lostBridgedHolders.ts).
      if (signal.aborted && stopping()) return answer;
      await sideLog?.end(key, { input: parsed.value, ...ended });
      call.emitLive({ ...record });
      return withAttachedMedia(answer, attachedPlaces(record, taken ?? []));
    } finally {
      holds.release();
      release();
    }
  },
};

/**
 * Whether each part of the call's content result goes with the bash call's result: the media
 * parts, in bridgedCallMedia's order, get the take's answers (BashCallResultTake.add).
 */
function attachedPlaces(record: EndedBridgeCallRecord, taken: readonly boolean[]): boolean[] {
  const output = record.result.output;
  if (!isToolContentResult(output)) return [];
  let next = 0;
  return output.value.map((part) => isMediaPart(part) && taken[next++] === true);
}

/**
 * The answer with each media part marked by whether it goes with the bash call's result, so the
 * CLI says so and the model needs no attach_file call for it. A part the result left out
 * (--no-attach, a type no request attaches, its budget, a bash call that already returned) stays
 * a saved file the CLI names. The answer has a part for each part of the content result, in its
 * order (mcpToModelOutput converts them one by one), so `attached` is by place: copies of one
 * image can differ.
 */
function withAttachedMedia(
  answer: BridgedToolCallAnswer,
  attached: readonly boolean[]
): BridgedToolCallAnswer {
  // Only a content result has media parts; a JSON tool's own fields stay as they are.
  if (attached.length === 0) return answer;
  const at = (index: number) => attached[index] === true;
  if (answer.format === "text") {
    return {
      ...answer,
      parts: answer.parts.map((part, index) =>
        part.type === "media" ? { ...part, attached: at(index) } : part
      ),
    };
  }
  if (!Array.isArray(answer.value)) return answer;
  return {
    ...answer,
    value: answer.value.map((part: unknown, index) =>
      isPlainObject(part) && typeof part.mediaType === "string"
        ? { ...part, attached: at(index) }
        : part
    ),
  };
}

/**
 * Calls that act through their bash call's own tool result (an attachment, a context rollover),
 * so only while that call runs in the foreground: once bash gave the model its result, nothing
 * would carry them.
 */
const FOREGROUND_ONLY_TOOLS: ReadonlySet<string> = new Set(["attach_file", "new_context"]);

function refuseAfterResult(name: string): void {
  if (!FOREGROUND_ONLY_TOOLS.has(name)) return;
  throw new BridgeRefusal(
    409,
    `${name} acts only while its bash call runs in the foreground; this bash call already ` +
      "returned its result (it ended or moved to the background). Run it from a new bash call."
  );
}

/** Calls that wait on a child task or a workflow run: they also get a start row and a record. */
const BLOCKING_TOOLS: ReadonlySet<string> = new Set([
  "task",
  "task_send_message",
  "workflow_run",
  "workflow_resume",
]);

/** A task_send_message waits for its answer only with wait; it returns once delivered otherwise. */
function blocks(name: string, input: unknown): boolean {
  if (name === "task_send_message") return isPlainObject(input) && input.wait === true;
  return BLOCKING_TOOLS.has(name);
}

function liveRecord(
  key: BridgeCallKey,
  input: unknown,
  processId: string | null
): BridgeCallRecord {
  return {
    callId: key.callId,
    messageId: key.messageId,
    parentToolCallId: key.parentToolCallId,
    toolName: key.toolName,
    input,
    ts: Date.now(),
    processId,
    work: null,
    result: null,
  };
}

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
  /** The call's command now runs as this background process. */
  readonly bindProcess: (processId: string) => void;
  /**
   * Bash gives the model its result now (it ended or moved to the background): the bridged calls
   * that ended through this call's token so far, in the order they ended. From then on
   * attach_file and new_context through the token are refused.
   */
  readonly takeResultCalls: () => BashResultCall[];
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
  /**
   * Shows each side-log append of a bridged call in the UI (bridgeCallLiveEvent), also one that
   * a process the bash call left running makes after the call returned.
   */
  emitBridgeCall?: (record: BridgeCallRecord) => void;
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
  /** Where the side log goes; none: no side log (tests). */
  sideLog?: BridgeCallLogDirs;
  /** Null: this process cannot start its own CLI, so bash gets no bridge. */
  cliLaunch: XumCliLaunch | null;
  /** The operations a token may call; BRIDGE_OPS by default. */
  ops?: Readonly<Record<string, BridgeOp>>;
}

type BridgeAnswerBody = { ok: true; result: unknown } | { ok: false; error: BridgeErrorBody };

function send(res: http.ServerResponse, status: number, body: BridgeAnswerBody): void {
  if (res.writableEnded || res.destroyed) return;
  // A notice sent the status line already: the answer is the last line, with its own status.
  if (res.headersSent) {
    res.end(`${JSON.stringify({ ...body, status })}\n`);
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Writes each notice as a line, for a CLI that asked for them; drops them otherwise. */
function noticeLines(req: http.IncomingMessage, res: http.ServerResponse): (text: string) => void {
  if (req.headers.accept?.includes(XUM_TOOL_NOTICES_MEDIA_TYPE) !== true) return () => undefined;
  return (text) => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) res.writeHead(200, { "content-type": XUM_TOOL_NOTICES_MEDIA_TYPE });
    res.write(`${JSON.stringify({ notice: text })}\n`);
  };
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
  readonly sideLog: BridgeCallLog | null;
  private readonly openWork = new BridgedOpenWork();
  private readonly holders = new BridgedHolders();
  private stopping = false;

  constructor(private readonly options: XumToolBridgeServiceOptions) {
    this.ops = new Map(Object.entries(options.ops ?? BRIDGE_OPS));
    this.sideLog = options.sideLog !== undefined ? new BridgeCallLog(options.sideLog) : null;
  }

  forTurn(turn: XumToolBridgeTurn): TurnBridge {
    // A Stop or archive revokes while the turn may still run bash calls: they get no token.
    const generation = this.tokens.generationOf(turn.workspaceId);
    const { emitBridgeCall, ...callTurn } = turn;
    return {
      bash: {
        openCall: (toolCallId) =>
          this.openCall({ ...callTurn, toolCallId }, generation, emitBridgeCall),
      },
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

  /**
   * Xum began to stop: the calls it cuts from now on (their CLI dies with the shell that ran it)
   * stay open in the side log, as after a crash, and their children's holders count as lost.
   */
  beginShutdown(): void {
    this.stopping = true;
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

  /** Whether bash calls get a bridge: this process can start its own CLI (resolveXumCliLaunch). */
  get available(): boolean {
    return this.options.cliLaunch !== null;
  }

  private async openCall(
    input: Omit<BridgeCallInput, "emitLive">,
    generation: BridgeGeneration,
    emitBridgeCall: XumToolBridgeTurn["emitBridgeCall"]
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
    const emitLive = emitBridgeCall ?? (() => undefined);
    const minted = this.stopped ? undefined : this.tokens.mint({ ...input, emitLive }, generation);
    if (minted === undefined) return null;
    const { token, call } = minted;
    return {
      env: {
        [XUM_TOOL_URL_ENV]: `http://127.0.0.1:${port}/workspaces/${encodeURIComponent(input.workspaceId)}`,
        [XUM_TOOL_TOKEN_ENV]: token,
      },
      pathDir: shim.dir,
      bindProcess: (processId) => this.tokens.bindProcess(token, processId),
      takeResultCalls: () => call.resultTake.take(),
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
      // A thrown non-Error could carry anything: the CLI gets a fixed message for it.
      const message = error instanceof Error ? error.message : "the bridge operation failed";
      send(res, 500, { ok: false, error: { message } });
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
    if (typeof op !== "function") {
      throw new BridgeRefusal(404, `unknown bridge operation: ${target.op}`);
    }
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
      sideLog: this.sideLog,
      openWork: this.openWork,
      holders: this.holders,
      stopping: () => this.stopping,
      notice: noticeLines(req, res),
    });
    if (call.revoked.aborted) throw new BridgeRefusal(401, "the token was revoked during the call");
    return result;
  }
}
