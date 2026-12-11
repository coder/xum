/**
 * The driver of bashOnlyParity.oracle.ts: it runs one session plan twice through the real turn
 * path, once in flat mode (each tool call is the model's own call) and once in bash-only mode
 * (the model's only tool is bash, whose script makes the same calls as `xum tool <name>`), and
 * reads each consumer of tool calls in both runs.
 *
 * Both runs build the tools the production way (getToolsForModel, and splitBashOnlyTools for
 * bash-only), rebuild each turn's request from chat.jsonl (assemblePromptPayload), and stream it
 * through a real StreamManager whose model is the AI SDK's MockLanguageModelV3, so the tools
 * execute. Bash-only bash is the real bash tool: its script runs `xum tool` through the shim the
 * bridge puts on PATH, the bridge's listener validates and executes each call, and the side log
 * (bridge-calls.jsonl) records it. Services the tools call but no consumer reads (the task,
 * goal and notification services) are small in-memory fakes, the same object type in both runs.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Tool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";

import { applyWorkspaceChatEventToAggregator } from "@/browser/utils/messages/applyWorkspaceChatEventToAggregator";
import { findOpenAskUserQuestions } from "@/browser/utils/messages/openAskUserQuestions";
import { StreamingMessageAggregator } from "@/browser/utils/messages/StreamingMessageAggregator";
import { getToolComponent } from "@/browser/features/Tools/Shared/getToolComponent";
import { GenericToolCall } from "@/browser/features/Tools/GenericToolCall";
import type { WorkspaceChatMessage } from "@/common/orpc/types";
import { createMuxMessage, type DisplayedMessage, type MuxMessage } from "@/common/types/message";
import type { BridgeCallRecord } from "@/common/types/stream";
import { bashInput } from "@/common/utils/tools/bashInput";
import {
  bridgeCallsByBashCall,
  type BridgedCallsByBashCall,
} from "@/common/utils/tools/bridgeCalls";
import { getToolsForModel, type ToolConfiguration } from "@/common/utils/tools/tools";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { extractLoadedSkillSnapshotsFromMessages } from "@/node/services/agentSkills/loadedSkillSnapshots";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { hasUnconsumedNewContextRequest } from "@/node/services/contextWindowRollover";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createStreamManagerForTests } from "@/node/services/streamManager.testHarness";
import { Config } from "@/node/config";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesNode } from "@/node/services/sessionFiles/nodeSessionFiles";
import { buildSessionLocks } from "@/node/services/sessionLocks/buildSessionLocks.testHarness";
import { SessionLocksNode } from "@/node/services/sessionLocks/nodeSessionLocks";
import { splitBashOnlyTools } from "@/node/services/toolMode";
import { withExecutionScope } from "@/node/services/tools/withExecutionScope";
import { assemblePromptPayload } from "@/node/services/turnContextAssembler";
import { readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";

// ---------------------------------------------------------------------------------------------
// The plan: what the model does, turn by turn. Flat and bash-only read the same plan.
// ---------------------------------------------------------------------------------------------

/** The tools a session calls; each is reached through `xum tool` in bash-only. */
export const SESSION_TOOLS = ["todo_write", "ask_user_question", "agent_skill_read"] as const;
export type SessionTool = (typeof SESSION_TOOLS)[number];

/** One tool call of the session, numbered across the whole session. */
export interface PlannedCall {
  ordinal: number;
  tool: SessionTool;
  input: Record<string, unknown>;
}

/**
 * How a step's bash call runs. "foreground": to its end; "background": async_after_ms 0 in
 * bash-only (run_in_background in flat), so its calls come after the bash call returned; "queued":
 * a message is queued while it runs, which moves it to the background.
 */
export type StepMove = "foreground" | "background" | "queued";

export interface PlannedStep {
  /** The shell command's own text, which the bash call prints. */
  echo: string;
  move: StepMove;
  calls: PlannedCall[];
}

export type TurnTrigger =
  | { kind: "user"; text: string }
  /** The user answers the session's ask_user_question call `ordinal`. */
  | { kind: "answer"; ordinal: number; answer: string };

export interface PlannedTurn {
  trigger: TurnTrigger;
  steps: PlannedStep[];
  finalText: string;
}

export interface SessionPlan {
  turns: PlannedTurn[];
  /** A compaction boundary before this turn, or null. */
  compactBefore: number | null;
}

export type Mode = "flat" | "bashOnly";

// ---------------------------------------------------------------------------------------------
// What the driver records: each consumer's state at a checkpoint, with call ids renamed to the
// call they name, since a bridged call's id is the bridge's own (`xumtool-<uuid>`).
// ---------------------------------------------------------------------------------------------

export interface BashCardView {
  bashId: string;
  kind: string;
  title: string | null;
  status: string;
}

export interface CallView {
  call: string;
  tool: string;
  status: string;
}

export interface ConsumerState {
  /** Every tool call's card (flat) or line on its bash card (bash-only), in transcript order. */
  calls: CallView[];
  bashCards: BashCardView[];
  todos: unknown[];
  openQuestions: Array<{ call: string; questions: string[] }>;
  loadedSkills: string[];
  backendLoadedSkills: string[];
  newContextRequested: boolean;
  /** The media parts each model request carried, per request of the session. */
  requestMedia: string[][];
}

export interface ModeRun {
  mode: Mode;
  checkpoints: Array<{ checkpoint: string; state: ConsumerState }>;
  errors: string[];
}

// ---------------------------------------------------------------------------------------------
// The fixtures every session shares: global skills to read (under the session's Xum home).
// ---------------------------------------------------------------------------------------------

export const SKILL_NAMES = ["deploy-notes", "review-steps"] as const;

async function writeSkills(xumHome: string): Promise<void> {
  for (const name of SKILL_NAMES) {
    const dir = path.join(xumHome, "skills", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: How to ${name}.\n---\n\n# ${name}\n\nSteps for ${name}.\n`
    );
  }
}

const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const WORKSPACE_ID = "parity-ws";
const MODEL_STRING = "anthropic:claude-opus-5-5";
const SYSTEM = "You are a test agent.";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** The flat-mode id of a planned call, and the bash call ids of a step. */
const flatCallId = (ordinal: number) => `call-${ordinal}`;
const bashCallId = (turn: number, step: number) => `bash-${turn}-${step}`;
const assistantId = (turn: number) => `assistant-${turn}`;

/** A step's shell command in bash-only: the echo, then each call as `xum tool`. */
function bashOnlyScript(step: PlannedStep): string {
  const lines = [`echo ${shellQuote(step.echo)}`];
  for (const call of step.calls) {
    lines.push(`xum tool ${call.tool} --json ${shellQuote(JSON.stringify(call.input))}`);
  }
  return lines.join("\n");
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The model's calls of one step, as the mode's model makes them. */
function stepToolCalls(
  mode: Mode,
  turn: number,
  stepIndex: number,
  step: PlannedStep
): Array<{ toolCallId: string; toolName: string; input: unknown }> {
  const bashId = bashCallId(turn, stepIndex);
  if (mode === "bashOnly") {
    return [
      {
        toolCallId: bashId,
        toolName: "bash",
        input: {
          command: bashOnlyScript(step),
          description: step.echo,
          ...(step.move === "background" ? { async_after_ms: 0 } : {}),
        },
      },
    ];
  }
  return [
    {
      toolCallId: bashId,
      toolName: "bash",
      input: {
        script: `echo ${shellQuote(step.echo)}`,
        display_name: step.echo,
        run_in_background: step.move === "background",
        timeout_secs: 60,
      },
    },
    ...step.calls.map((call) => ({
      toolCallId: flatCallId(call.ordinal),
      toolName: call.tool,
      input: call.input,
    })),
  ];
}

function streamOf(chunks: LanguageModelV3StreamPart[]) {
  return { stream: simulateReadableStream({ chunks }) };
}

function toolStepChunks(
  calls: Array<{ toolCallId: string; toolName: string; input: unknown }>
): LanguageModelV3StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    ...calls.map(
      (call): LanguageModelV3StreamPart => ({
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: JSON.stringify(call.input),
      })
    ),
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: USAGE },
  ];
}

function textStepChunks(text: string): LanguageModelV3StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: text },
    { type: "text-end", id: "answer" },
    { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: USAGE },
  ];
}

/** The media parts of one request's prompt, as `mediaType:filename:length`. */
function promptMedia(prompt: LanguageModelV3Prompt): string[] {
  const media: string[] = [];
  for (const message of prompt) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "file") {
        const data = typeof part.data === "string" ? part.data : String(part.data);
        media.push(`${part.mediaType}:${part.filename ?? ""}:${data.length}`);
      }
    }
  }
  return media;
}

// ---------------------------------------------------------------------------------------------
// One mode's run.
// ---------------------------------------------------------------------------------------------

/** Faults a calibration injects into the run (a wrong production stand-in). */
export interface DriverFaults {
  /** Drop the side-log rows of this tool after each turn (a bridge that does not log them). */
  dropSideLogTool?: string;
}

interface Session {
  mode: Mode;
  root: string;
  cwd: string;
  sessionDir: string;
  config: Config;
  history: HistoryService;
  bridge: XumToolBridgeService | null;
  backgroundProcesses: BackgroundProcessManager;
  live: StreamingMessageAggregator;
  nextSequence: number;
  requestMedia: string[][];
  errors: string[];
  faults: DriverFaults;
}

async function openSession(mode: Mode, faults: DriverFaults): Promise<Session> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bash-only-parity-"));
  const config = new Config(root);
  const cwd = path.join(root, "project");
  await fs.mkdir(cwd, { recursive: true });
  await writeSkills(path.join(root, "home"));
  const sessionDir = path.join(config.sessionsDir, WORKSPACE_ID);
  await fs.mkdir(sessionDir, { recursive: true });
  const bridge =
    mode === "bashOnly"
      ? new XumToolBridgeService({
          xumHome: path.join(root, "home"),
          sideLog: {
            sessionsDir: config.sessionsDir,
            openCallsDir: path.join(root, "open-calls"),
          },
          cliLaunch: {
            execPath: "bun",
            entry: path.join(REPO_ROOT, "src/cli/index.ts"),
            electron: false,
          },
        })
      : null;
  return {
    mode,
    root,
    cwd,
    sessionDir,
    config,
    history: openHistory(config),
    bridge,
    backgroundProcesses: new BackgroundProcessManager(path.join(root, "bg")),
    live: new StreamingMessageAggregator(new Date(0).toISOString(), WORKSPACE_ID),
    nextSequence: 0,
    requestMedia: [],
    errors: [],
    faults,
  };
}

/** A HistoryService over the session's files; a reload opens a fresh one. */
function openHistory(config: Config): HistoryService {
  return new HistoryService(
    config,
    buildSessionFiles(SessionFilesNode),
    buildSessionLocks(SessionLocksNode)
  );
}

async function closeSession(session: Session): Promise<void> {
  await session.backgroundProcesses.terminateAll();
  await session.bridge?.stop();
  await fs.rm(session.root, { recursive: true, force: true });
}

function toolConfig(session: Session, tempDir: string, queued: () => boolean): ToolConfiguration {
  const runtime = new LocalRuntime(session.cwd);
  return {
    cwd: session.cwd,
    runtime,
    runtimeTempDir: tempDir,
    workspaceId: WORKSPACE_ID,
    workspaceSessionDir: session.sessionDir,
    sessionLocks: nodeSessionLocks,
    backgroundProcessManager: session.backgroundProcesses,
    bashVariant: session.mode === "bashOnly" ? "bashOnly" : "flat",
    hasQueuedMessages: queued,
    xumScope: { type: "global", xumHome: path.join(session.root, "home") },
    trusted: true,
  };
}

async function appendRow(session: Session, message: MuxMessage): Promise<void> {
  const sequenced: MuxMessage = {
    ...message,
    metadata: { ...message.metadata, historySequence: session.nextSequence },
  };
  const result = await session.history.appendToHistory(WORKSPACE_ID, sequenced);
  if (!result.success) throw new Error(result.error);
  session.nextSequence += 1;
  session.live.handleMessage({ ...sequenced, type: "message" } as unknown as WorkspaceChatMessage);
}

async function readHistory(history: HistoryService): Promise<MuxMessage[]> {
  const result = await history.getHistoryFromLatestBoundary(WORKSPACE_ID);
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/**
 * Waits until every background bash call of the workspace exited, so its `xum tool` calls ended.
 * The manager notices an exit when it lists its processes, so this lists them until none runs.
 */
async function backgroundSettled(session: Session): Promise<void> {
  const deadline = Date.now() + 30_000;
  const running = async () =>
    (await session.backgroundProcesses.list(WORKSPACE_ID)).some(
      (process) => process.status === "running"
    );
  while (await running()) {
    if (Date.now() > deadline) throw new Error("a background bash call did not exit");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function triggerRow(
  session: Session,
  turn: number,
  trigger: TurnTrigger,
  calls: CallIds
): MuxMessage {
  if (trigger.kind === "user") return createMuxMessage(`user-${turn}`, "user", trigger.text);
  const toolCallId = calls.idOf(trigger.ordinal);
  return createMuxMessage(`user-${turn}`, "user", `The user answered: ${trigger.answer}`, {
    muxMetadata: {
      type: "normal",
      askUserQuestionAnswer: { toolCallId, answers: { [QUESTION_TEXT]: trigger.answer } },
    },
  });
}

export const QUESTION_TEXT = "Which database?";

/**
 * The ids each mode gave the session's calls: flat, the model's; bash-only, the bridge's, in the
 * side log's order under each bash call (the order the script made them).
 */
interface CallIds {
  idOf: (ordinal: number) => string;
  callOf: (id: string) => string;
}

function callIds(plan: SessionPlan, mode: Mode, records: readonly BridgeCallRecord[]): CallIds {
  if (mode === "flat") {
    return { idOf: flatCallId, callOf: (id) => id };
  }
  const byOrdinal = new Map<number, string>();
  const byId = new Map<string, string>();
  plan.turns.forEach((turn, turnIndex) =>
    turn.steps.forEach((step, stepIndex) => {
      const made = records.filter(
        (record) =>
          record.messageId === assistantId(turnIndex) &&
          record.parentToolCallId === bashCallId(turnIndex, stepIndex)
      );
      made.forEach((record, index) => {
        const call = step.calls[index];
        const name = call === undefined ? `extra-${record.callId}` : flatCallId(call.ordinal);
        if (call !== undefined) byOrdinal.set(call.ordinal, record.callId);
        byId.set(record.callId, name);
      });
    })
  );
  return {
    idOf: (ordinal) => byOrdinal.get(ordinal) ?? `missing-${ordinal}`,
    callOf: (id) => byId.get(id) ?? id,
  };
}

async function runTurn(session: Session, plan: SessionPlan, turnIndex: number): Promise<void> {
  const turn = plan.turns[turnIndex];
  const messageId = assistantId(turnIndex);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  await appendRow(
    session,
    triggerRow(session, turnIndex, turn.trigger, callIds(plan, session.mode, records))
  );

  let queued = false;
  const tempDir = path.join(session.root, `turn-${turnIndex}`);
  await fs.mkdir(tempDir, { recursive: true });
  const config = toolConfig(session, tempDir, () => queued);
  const turnBridge = session.bridge?.forTurn({
    workspaceId: WORKSPACE_ID,
    messageId,
    agentId: "exec",
    // As turnRequestBuilder does: live only while the bash call runs in this turn's stream.
    emitBridgeCall: (call) => {
      const stream = streamManager.getStreamInfo(WORKSPACE_ID);
      if (
        stream?.messageId !== messageId ||
        stream.toolCompletionTimestamps.has(call.parentToolCallId)
      )
        return;
      session.live.handleBridgeCall({ type: "bridge-call", workspaceId: WORKSPACE_ID, call });
    },
  });
  if (turnBridge) config.xumToolBridge = turnBridge.bash;
  const all = await getToolsForModel(
    MODEL_STRING,
    config,
    WORKSPACE_ID,
    new InitStateManager(session.config)
  );
  const kit: Record<string, Tool> = { bash: all.bash };
  for (const name of SESSION_TOOLS) kit[name] = all[name];
  const split = splitBashOnlyTools(session.mode === "bashOnly" ? "bashOnly" : "flat", kit, {
    switchableAgents: undefined,
    effectiveToolPolicy: undefined,
  });
  if (split.bridged) turnBridge?.publishTools(split.bridged);

  const history = await readHistory(session.history);
  const payload = await assemblePromptPayload({
    history,
    systemMessage: SYSTEM,
    volatileSystemSuffixLength: 0,
    tools: split.modelTools,
    modelString: MODEL_STRING,
    routeProvider: "anthropic",
    providerForMessages: "anthropic",
    effectiveThinkingLevel: "off",
    effectiveAgentId: "exec",
    toolNamesForSentinel: Object.keys(split.modelTools).sort(),
    anthropicCacheTtl: "1h",
    workspaceId: WORKSPACE_ID,
  });
  const historySequence = session.nextSequence;
  await session.history.appendToHistory(WORKSPACE_ID, {
    id: messageId,
    role: "assistant",
    metadata: { historySequence, partial: true, model: MODEL_STRING },
    parts: [],
  });
  session.nextSequence += 1;

  const streamManager = createStreamManagerForTests(session.history, {
    eventSink: (event) => {
      applyWorkspaceChatEventToAggregator(session.live, event as unknown as WorkspaceChatMessage);
    },
  });
  let request = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const stepIndex = request;
      request += 1;
      session.requestMedia.push(promptMedia(options.prompt));
      // The previous step's background calls end before the model's next step, so both modes
      // make the session's calls in the same order.
      await backgroundSettled(session);
      const step = turn.steps[stepIndex];
      if (step === undefined) return streamOf(textStepChunks(turn.finalText));
      queued = step.move === "queued";
      return streamOf(toolStepChunks(stepToolCalls(session.mode, turnIndex, stepIndex, step)));
    },
  });
  const streamToken = streamManager.generateStreamToken();
  const executionScope = { workspaceId: WORKSPACE_ID, messageId, token: streamToken };
  const started = await streamManager.startStream({
    workspaceId: WORKSPACE_ID,
    messageId,
    historySequence,
    model,
    modelString: MODEL_STRING,
    messages: payload.messages,
    system: payload.system,
    tools: payload.tools && withExecutionScope(payload.tools, executionScope),
    providedStreamToken: streamToken,
    executionScope,
    initialMetadata: session.mode === "bashOnly" ? { toolMode: "bashOnly" } : {},
    runtime: config.runtime,
    // StreamManager removes the stream's temp dir when the stream ends.
    providedRuntimeTempDir: tempDir,
  });
  if (!started.success) throw new Error(JSON.stringify(started.error));
  const completion = await started.data.completion;
  if (completion.status !== "completed")
    session.errors.push(`turn ${turnIndex}: ${completion.status}`);
  await backgroundSettled(session);
  if (session.faults.dropSideLogTool !== undefined)
    await dropSideLogRows(session, session.faults.dropSideLogTool);
}

async function dropSideLogRows(session: Session, toolName: string): Promise<void> {
  const file = path.join(session.sessionDir, "bridge-calls.jsonl");
  const text = await fs.readFile(file, "utf8").catch(() => "");
  const kept = text
    .split("\n")
    .filter((line) => line.length > 0 && !line.includes(`"toolName":"${toolName}"`));
  await fs.writeFile(file, kept.map((line) => `${line}\n`).join(""));
}

async function appendCompactionBoundary(session: Session, epoch: number): Promise<void> {
  await appendRow(
    session,
    createMuxMessage(`summary-${epoch}`, "assistant", "Summary of the work so far.", {
      synthetic: true,
      uiVisible: true,
      compacted: "user",
      compactionEpoch: epoch,
      compactionBoundary: true,
      muxMetadata: { type: "compaction-summary" },
    })
  );
}

// ---------------------------------------------------------------------------------------------
// The consumers, read at a checkpoint.
// ---------------------------------------------------------------------------------------------

function toolRows(displayed: readonly DisplayedMessage[]) {
  return displayed.filter(
    (row): row is Extract<DisplayedMessage, { type: "tool" }> => row.type === "tool"
  );
}

function cardKind(toolName: string, args: unknown, result: unknown): string {
  const component = getToolComponent(toolName, args, result);
  return component === GenericToolCall ? "generic" : toolName;
}

function readConsumers(
  aggregator: StreamingMessageAggregator,
  messages: MuxMessage[],
  bridged: BridgedCallsByBashCall,
  ids: CallIds,
  requestMedia: string[][]
): ConsumerState {
  const displayed = aggregator.getDisplayedMessages();
  const calls: CallView[] = [];
  const bashCards: BashCardView[] = [];
  for (const row of toolRows(displayed)) {
    if (row.toolName !== "bash") {
      calls.push({ call: ids.callOf(row.toolCallId), tool: row.toolName, status: row.status });
      continue;
    }
    bashCards.push({
      bashId: row.toolCallId,
      kind: cardKind(row.toolName, row.args, row.result),
      title: bashInput(row.args)?.display_name ?? null,
      status: row.status,
    });
    for (const nested of row.nestedCalls ?? []) {
      calls.push({
        call: ids.callOf(nested.toolCallId),
        tool: nested.toolName,
        status:
          nested.state === "output-available"
            ? nested.failed
              ? "failed"
              : "completed"
            : nested.state,
      });
    }
  }
  return {
    calls,
    bashCards,
    todos: aggregator.getCurrentTodos(),
    openQuestions: findOpenAskUserQuestions(WORKSPACE_ID, displayed).map((row) => ({
      call: ids.callOf(row.toolCallId),
      questions: ((row.args as { questions?: Array<{ question: string }> }).questions ?? []).map(
        (question) => question.question
      ),
    })),
    loadedSkills: aggregator.getLoadedSkills().map((skill) => skill.name),
    backendLoadedSkills: extractLoadedSkillSnapshotsFromMessages(messages, bridged).map(
      (snapshot) => snapshot.name
    ),
    newContextRequested: hasUnconsumedNewContextRequest(messages),
    requestMedia,
  };
}

async function liveCheckpoint(session: Session, plan: SessionPlan): Promise<ConsumerState> {
  const messages = await readHistory(session.history);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  return readConsumers(
    session.live,
    messages,
    bridgeCallsByBashCall(records),
    callIds(plan, session.mode, records),
    [...session.requestMedia]
  );
}

/** A reload: a fresh HistoryService over the same files, and a fresh aggregator from replay. */
async function reloadCheckpoint(session: Session, plan: SessionPlan): Promise<ConsumerState> {
  const fresh = openHistory(session.config);
  const messages = await readHistory(fresh);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  const aggregator = new StreamingMessageAggregator(new Date(0).toISOString(), WORKSPACE_ID);
  // As WorkspaceStore applies a full replay at caught-up: the records, then the rows.
  aggregator.loadBridgeCalls(records, "replace");
  aggregator.loadHistoricalMessages(messages, false, { mode: "replace" });
  aggregator.pruneBridgeCalls();
  return readConsumers(
    aggregator,
    messages,
    bridgeCallsByBashCall(records),
    callIds(plan, session.mode, records),
    [...session.requestMedia]
  );
}

export async function runMode(
  plan: SessionPlan,
  mode: Mode,
  faults: DriverFaults = {}
): Promise<ModeRun> {
  const session = await openSession(mode, faults);
  const checkpoints: ModeRun["checkpoints"] = [];
  try {
    for (let turnIndex = 0; turnIndex < plan.turns.length; turnIndex += 1) {
      if (plan.compactBefore === turnIndex) await appendCompactionBoundary(session, 1);
      await runTurn(session, plan, turnIndex);
      checkpoints.push({
        checkpoint: `turn ${turnIndex}`,
        state: await liveCheckpoint(session, plan),
      });
    }
    checkpoints.push({ checkpoint: "reload", state: await reloadCheckpoint(session, plan) });
  } catch (error) {
    session.errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  } finally {
    await closeSession(session);
  }
  return { mode, checkpoints, errors: session.errors };
}
