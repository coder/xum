/**
 * Turn-only operations for workspaceCli.tool. A trace identifies the bash invocation and its
 * attempt; it grants no access. The router supplies the authenticated workspace and lifetime.
 */
import { randomUUID } from "node:crypto";
import type { Tool } from "ai";
import { XUM_TOOL_CALL_ID_ENV } from "@/common/constants/xumToolBridge";
import type {
  BridgeAnswer,
  BridgeErrorBody,
  BridgedToolCallAnswer,
  BridgedToolCallRequest,
  BridgedToolSummary,
} from "@/common/types/xumToolBridge";
import { isMediaPart } from "@/common/utils/attachments/toolAttachmentParts";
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
import { BRIDGED_OPEN_WORK_MAX, BridgedOpenWork } from "./bridgedOpenWork";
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
import { WorkspaceTraces, type BridgeCall, type BridgeCallInput } from "./workspaceTraces";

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
function takeOpenWork(openWork: BridgedOpenWork, workspaceId: string, name: string): () => void {
  const release = openWork.take(workspaceId, 1);
  if (release !== undefined) return release;
  throw new BridgeRefusal(
    429,
    `bridged calls in this workspace may keep at most ${BRIDGED_OPEN_WORK_MAX} workflow runs open. Wait for one to finish, then retry ${name}.`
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
    signal.throwIfAborted();
    const key: BridgeCallKey = {
      workspaceId: call.workspaceId,
      callId: newBridgeCallId(randomUUID()),
      messageId: call.messageId,
      parentToolCallId: call.toolCallId,
      toolName: name,
    };
    const live = liveRecord(key, parsed.value, [...call.processIds][0] ?? null);
    const workflow = name === "workflow_run" || name === "workflow_resume";
    const release = workflow ? takeOpenWork(openWork, call.workspaceId, name) : undefined;
    const holds = holders.open();
    // The slots stay taken until the tool settles: by then what it started reported or was stopped.
    try {
      if (workflow) {
        await sideLog?.start(key, parsed.value, live.processId);
        call.emitLive({ ...live });
      }
      const started = async (work: StartedWork) => {
        if (work.kind === "tasks") holds.add(work.taskIds);
        live.work = work;
        await sideLog?.spawned(key, work);
        call.emitLive({ ...live });
      };
      signal.throwIfAborted();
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
      release?.();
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

/** What one bash call gets from the bridge. */
export interface BashCallBridgeGrant {
  readonly env: Readonly<Record<string, string>>;
  /** Goes first on PATH: it holds the `xum` shim. */
  readonly pathDir: string;
  /** The call's command now runs as this background process. */
  readonly bindProcess: (processId: string) => void;
  /**
   * Bash gives the model its result now (it ended or moved to the background): the bridged calls
   * that ended through this call so far, in the order they ended. From then on
   * attach_file and new_context through the trace are refused.
   */
  readonly takeResultCalls: () => BashResultCall[];
}

/** The bridge as one turn attempt's bash tool sees it. */
export interface BashCallBridge {
  /** Returns null when the CLI or workspace binding is unavailable. */
  openCall(toolCallId: string, startsInBackground?: boolean): Promise<BashCallBridgeGrant | null>;
}

export interface XumToolBridgeTurn {
  workspaceId: string;
  messageId: string;
  /** The agent that owns this attempt. */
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
  /** The tools the attempt sends the model; only this attempt's calls resolve them. */
  readonly publishTools: (tools: Readonly<Record<string, Tool>>) => void;
}

export interface XumToolBridgeServiceOptions {
  /** This process's Xum home; the shim goes under it. */
  xumHome: string;
  /** Where the side log goes; none: no side log (tests). */
  sideLog?: BridgeCallLogDirs;
  /** Null: this process cannot start its own CLI, so bash gets no bridge. */
  cliLaunch: XumCliLaunch | null;
  /** The operations the bridge serves; BRIDGE_OPS by default. */
  ops?: Readonly<Record<string, BridgeOp>>;
}

export class XumToolBridgeService {
  private readonly traces = new Map<string, WorkspaceTraces>();
  private workspaceEnvironment?: (workspaceId: string) => Promise<Record<string, string>>;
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

  setWorkspaceEnvironment(fn: (workspaceId: string) => Promise<Record<string, string>>): void {
    this.workspaceEnvironment = fn;
  }

  foregroundLifetime(workspaceId: string, traceId: string): AbortSignal | undefined {
    return this.traces.get(workspaceId)?.foregroundLifetime(traceId);
  }

  forTurn(turn: XumToolBridgeTurn): TurnBridge {
    const traces = this.traces.get(turn.workspaceId) ?? new WorkspaceTraces();
    this.traces.set(turn.workspaceId, traces);
    const attempt = traces.newAttempt();
    const { emitBridgeCall, ...callTurn } = turn;
    return {
      bash: {
        openCall: (toolCallId, startsInBackground = false) =>
          this.openCall(
            { ...callTurn, toolCallId, emitLive: emitBridgeCall ?? (() => undefined) },
            traces,
            attempt,
            startsInBackground
          ),
      },
      publishTools: (tools) => traces.publish(attempt, tools),
    };
  }

  revokeWorkspace(workspaceId: string): void {
    const traces = this.traces.get(workspaceId);
    this.traces.delete(workspaceId);
    traces?.retire();
  }

  revokeProcess(workspaceId: string, processId: string): void {
    this.traces.get(workspaceId)?.revokeProcess(processId);
  }

  /**
   * Xum began to stop: the calls it cuts from now on (their CLI dies with the shell that ran it)
   * stay open in the side log, as after a crash, and their children's holders count as lost.
   */
  beginShutdown(): void {
    this.stopping = true;
  }

  stop(): Promise<void> {
    this.stopped = true;
    for (const workspaceId of this.traces.keys()) this.revokeWorkspace(workspaceId);
    return Promise.resolve();
  }

  get available(): boolean {
    return (
      this.options.cliLaunch !== null && this.workspaceEnvironment !== undefined && !this.stopped
    );
  }

  private async openCall(
    input: BridgeCallInput,
    traces: WorkspaceTraces,
    attempt: number,
    startsInBackground: boolean
  ): Promise<BashCallBridgeGrant | null> {
    const launch = this.options.cliLaunch;
    if (this.stopped || launch === null || !this.workspaceEnvironment || !traces.accepts(attempt))
      return null;
    let shim: XumShim;
    let env: Record<string, string>;
    try {
      [shim, env] = await Promise.all([
        this.ensureShim(launch),
        this.workspaceEnvironment(input.workspaceId),
      ]);
    } catch {
      // Do not include binding errors in logs: the workspace environment is private.
      log.warn("[xum-tool-bridge] workspace CLI unavailable", { workspaceId: input.workspaceId });
      return null;
    }
    const trace = traces.open(input, attempt, startsInBackground);
    if (!trace) return null;
    return {
      env: { ...env, [XUM_TOOL_CALL_ID_ENV]: trace.traceId },
      pathDir: shim.dir,
      bindProcess: trace.bindProcess,
      takeResultCalls: trace.takeResultCalls,
    };
  }

  private ensureShim(launch: XumCliLaunch): Promise<XumShim> {
    this.shim ??= ensureXumShim(this.options.xumHome, launch).catch((error: unknown) => {
      this.shim = undefined;
      throw error;
    });
    return this.shim;
  }

  async dispatch(request: {
    workspaceId: string;
    traceId: string;
    op: string;
    input: unknown;
    signal: AbortSignal;
    notice: (text: string) => void;
  }): Promise<BridgeAnswer> {
    try {
      using trace = this.traces.get(request.workspaceId)?.acquire(request.traceId);
      if (!trace)
        throw new BridgeRefusal(
          403,
          "this bash call was revoked, belongs to another workspace or is from an earlier turn attempt"
        );
      const { call } = trace;
      const op = this.ops.get(request.op);
      if (!op) throw new BridgeRefusal(404, `unknown bridge operation: ${request.op}`);
      const signal = AbortSignal.any([request.signal, call.revoked]);
      signal.throwIfAborted();
      const result = await op({
        call,
        input: request.input,
        signal,
        sideLog: this.sideLog,
        openWork: this.openWork,
        holders: this.holders,
        stopping: () => this.stopping,
        notice: request.notice,
      });
      if (call.revoked.aborted)
        throw new BridgeRefusal(403, "the bash call was revoked during the operation");
      return { ok: true, result };
    } catch (error) {
      if (error instanceof BridgeRefusal) {
        return {
          ok: false,
          status: error.status,
          error: { message: error.message, ...error.details },
        };
      }
      const message = error instanceof Error ? error.message : "the bridge operation failed";
      return { ok: false, status: 500, error: { message } };
    }
  }
}
