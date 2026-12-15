/**
 * The driver of bashOnlyParity.oracle.ts: it runs one session plan twice through the real turn
 * path, once in flat mode (each tool call is the model's own call) and once in bash-only mode
 * (the model calls bash, whose script makes the same calls as `xum tool <name>`), and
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
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Tool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { createAnthropic } from "@ai-sdk/anthropic";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { applyWorkspaceChatEventToAggregator } from "@/browser/utils/messages/applyWorkspaceChatEventToAggregator";
import { findOpenAskUserQuestions } from "@/browser/utils/messages/openAskUserQuestions";
import { StreamingMessageAggregator } from "@/browser/utils/messages/StreamingMessageAggregator";
import { getToolComponent } from "@/browser/features/Tools/Shared/getToolComponent";
import { GenericToolCall } from "@/browser/features/Tools/GenericToolCall";
import { getNestedToolStatus } from "@/browser/features/Tools/Shared/toolStatus";
import type { WorkspaceChatMessage } from "@/common/orpc/types";
import { createMuxMessage, type DisplayedMessage, type MuxMessage } from "@/common/types/message";
import type { BridgeCallEvent, BridgeCallRecord, StreamEndEvent } from "@/common/types/stream";
import { bashInput } from "@/common/utils/tools/bashInput";
import { getToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import {
  bridgeCallsByBashCall,
  NO_BRIDGED_CALLS,
  type BridgedCallsByBashCall,
} from "@/common/utils/tools/bridgeCalls";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import { getToolsForModel, type ToolConfiguration } from "@/common/utils/tools/tools";
import { inThreadJsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { extractLoadedSkillSnapshotsFromMessages } from "@/node/services/agentSkills/loadedSkillSnapshots";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import { hasUnconsumedNewContextRequest } from "@/node/services/contextWindowRollover";
import { HistoryService } from "@/node/services/historyService";
import { InitStateManager } from "@/node/services/initStateManager";
import { createMCPClient, type MCPClientHandle } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { createStreamManagerForTests } from "@/node/services/streamManager.testHarness";
import { Config } from "@/node/config";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesNode } from "@/node/services/sessionFiles/nodeSessionFiles";
import { buildSessionLocks } from "@/node/services/sessionLocks/buildSessionLocks.testHarness";
import { SessionLocksNode } from "@/node/services/sessionLocks/nodeSessionLocks";
import {
  findLatestAgentReportOutcomeInParts,
  reportPartsOf,
} from "@/node/services/agentReportParts";
import { silentContinuationGoalAction } from "@/node/services/goalSilentContinuation";
import { hasNoInteractiveUser, splitBashOnlyTools } from "@/node/services/toolMode";
import { createsTask } from "@/node/services/tools/session_history";
import { withExecutionScope } from "@/node/services/tools/withExecutionScope";
import { wrapFetchWithAnthropicCacheControl } from "@/node/services/providerModelFactory";
import { assemblePromptPayload } from "@/node/services/turnContextAssembler";
import { bridgeCallLiveEvent } from "@/node/services/xumToolBridge/bridgeCallLive";
import { readBridgeCalls } from "@/node/services/xumToolBridge/bridgeCallLog";
import { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";

/** The MCP fixture server's echo tool (tests/fixtures/mcp/bridge-tools-server.ts). */
export const MCP_TOOL = "fixture_match";
/** Its tool that always answers with an MCP error result. */
export const MCP_FAILING_TOOL = "fixture_explode";
/** Its tool whose result carries 1x1 PNGs: one, two (`views`), or in an MCP error (`fail`). */
export const MCP_MEDIA_TOOL = "fixture_snapshot";

// ---------------------------------------------------------------------------------------------
// The plan: what the model does, turn by turn. Flat and bash-only read the same plan.
// ---------------------------------------------------------------------------------------------

/** The tools a session calls; each is reached through `xum tool` in bash-only. */
export const SESSION_TOOLS = [
  "todo_write",
  "ask_user_question",
  "agent_skill_read",
  "attach_file",
  "new_context",
  "notify",
  "agent_report",
  "set_goal",
  "complete_goal",
  "task",
  MCP_TOOL,
  MCP_FAILING_TOOL,
  MCP_MEDIA_TOOL,
] as const;
export type SessionTool = (typeof SESSION_TOOLS)[number];

/**
 * Calls that act through their bash call's own result (bashResultCalls.ts), so a plan makes them
 * only from a foreground step: the bridge refuses attach_file and new_context once that result
 * went to the model (FOREGROUND_ONLY_TOOLS), and a later call's media stay in the file the CLI
 * saves.
 */
export const FOREGROUND_ONLY: ReadonlySet<SessionTool> = new Set([
  "attach_file",
  "new_context",
  MCP_MEDIA_TOOL,
]);

/** One tool call of the session, numbered across the whole session. */
export interface PlannedCall {
  ordinal: number;
  tool: SessionTool;
  input: Record<string, unknown>;
}

/**
 * How a step's bash call runs. "foreground": to its end; "background": async_after_ms 0 in
 * bash-only (run_in_background in flat), so its calls come after the bash call returned; "queued":
 * a message is queued while it runs, which moves it to the background; "late" (a turn's last
 * step): bash-only's background process makes its calls after the turn's stream ended, where flat
 * makes them in the turn, so no later stream event of the turn shows them.
 */
export type StepMove = "foreground" | "background" | "queued" | "late";

export interface PlannedStep {
  /** The shell command's own text, which the bash call prints. */
  echo: string;
  move: StepMove;
  calls: PlannedCall[];
}

export type TurnTrigger =
  | { kind: "user"; text: string }
  /** An automatic goal turn: a silent finish decides the goal (silentContinuationGoalAction). */
  | { kind: "goal-continuation" }
  /** The user answers the session's ask_user_question call `ordinal`. */
  | { kind: "answer"; ordinal: number; answer: string };

export interface PlannedTurn {
  trigger: TurnTrigger;
  steps: PlannedStep[];
  finalText: string;
}

export interface SessionPlan {
  /**
   * A headless session (`xum run`, `xum workflow`, `xum acp`): its tool policy disables
   * ask_user_question, so it asks nothing.
   */
  headless: boolean;
  /** Automatic rollover is off (contextBudgetRolloverAvailable false): new_context refuses. */
  rolloverOff: boolean;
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
  /** The result the call's card (flat) or its line (bash-only) shows when opened. */
  result?: unknown;
  /** Whether it carries a time; the time itself is an allowed difference. */
  timed?: boolean;
}

export interface ConsumerState {
  /** Every tool call's card (flat) or bridged call record on its bash row (bash-only), in order. */
  calls: CallView[];
  bashCards: BashCardView[];
  todos: unknown[];
  openQuestions: {
    call: string;
    args: unknown;
    result: unknown;
    status: string;
    isPartial: boolean;
    historySequence: number;
    /** The assistant message the dock answers into. */
    historyId: string;
    /** The row has its own id (the dock keys its cards by it), and a time. */
    hasId: boolean;
    timed: boolean;
  }[];
  /** The bridge-call events another workspace's chat accepted (none: they are this chat's). */
  otherWorkspaceEvents: number;
  loadedSkills: string[];
  backendLoadedSkills: string[];
  newContextRequested: boolean;
  /** The media parts each model request carried, per request of the session. */
  requestMedia: string[][];
  /** The media groups the stored results hold for the next request, per assistant message. */
  storedMedia: string[][][];
  /** The report TaskService reads from the session's last assistant message. */
  agentReport: unknown;
  /** Each task call's line in the live transcript while its child ran, by task id. */
  whileRunning: Record<string, CallView | null>;
  /** The task ids the session's calls created, as session_history finds their creating row. */
  createdTasks: string[];
  goal: unknown;
  /** What each goal continuation turn's silent finish did to the goal, in turn order. */
  goalActions: string[];
  /** The browser notifications the live aggregator showed. */
  notifications: string[];
}

export interface ModeRun {
  mode: Mode;
  checkpoints: { checkpoint: string; state: ConsumerState }[];
  errors: string[];
}

export interface WireRun {
  /** Each turn's request bodies; the last turn is the probe after the reload. */
  turns: WireBody[][];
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

export const ATTACHMENT = "shot.png";
/** A file attach_file shows the user only: its content is no media. */
export const NOTES = "notes.txt";
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** The task ids a task call creates: one per call, named by the prompt's work item. */
export const taskIdOf = (prompt: string) => `task-${prompt.replaceAll(/[^a-z0-9]+/gi, "-")}`;

/**
 * TaskService as the task tool calls it: each create reports at once. Both runs get the same
 * fake, so a child's report is the same text in both.
 */
function fakeTaskService(whileWaiting: (taskId: string) => void) {
  return {
    create: (args: { prompt: string; title?: string }) =>
      Promise.resolve({
        success: true as const,
        data: { taskId: taskIdOf(args.prompt), kind: "agent", status: "running" },
      }),
    waitForAgentReport: (taskId: string) => {
      whileWaiting(taskId);
      return Promise.resolve({ reportMarkdown: `Report of ${taskId}.`, title: `Done ${taskId}` });
    },
    getAgentTaskStatus: () => "reported",
    markBackgroundWorkNotifyOnTerminal: () => undefined,
    stopDescendantAgentTask: () => Promise.resolve({ success: true as const, data: undefined }),
  };
}

/** WorkspaceGoalService as set_goal and complete_goal call it: one goal, kept in memory. */
function fakeGoalService() {
  let goal: Record<string, unknown> | null = null;
  return {
    current: () => goal,
    getGoal: () => Promise.resolve(goal),
    setGoal: (params: Record<string, unknown>) => {
      goal =
        params.status === "complete" && goal !== null
          ? { ...goal, status: "complete", completionSummary: params.completionSummary }
          : {
              goalId: `goal-${String(params.objective)}`,
              objective: params.objective,
              status: params.status,
              budgetCents: params.budgetCents ?? null,
              turnCap: params.turnCap ?? null,
            };
      return Promise.resolve({ success: true as const, data: goal });
    },
  };
}

const MCP_FIXTURE = path.join(REPO_ROOT, "tests/fixtures/mcp/bridge-tools-server.ts");
const MODEL_ID = "claude-opus-5-5";
const MODEL_STRING = `anthropic:${MODEL_ID}`;
const SYSTEM = "You are a test agent.";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** The flat-mode id of a planned call, and the bash call ids of a step. */
const flatCallId = (ordinal: number) => `call-${ordinal}`;
const bashCallId = (turn: number, step: number) => `bash-${turn}-${step}`;
const assistantId = (turn: number) => `assistant-${turn}`;

/**
 * A step's shell command in bash-only: each call as `xum tool`, then the echo. The echo ends the
 * script, so the bash call's own status is its script's, as the flat step's bash call's is: a call
 * that fails shows on its line, as on its flat card, and exits nonzero to the script.
 */
function bashOnlyScript(step: PlannedStep): string {
  const lines = step.calls.map(
    (call) => `xum tool ${call.tool} --json ${shellQuote(JSON.stringify(call.input))}`
  );
  return [...lines, `echo ${shellQuote(step.echo)}`].join("\n");
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The model's calls of one step, as the mode's model makes them. */
function stepToolCalls(
  mode: Mode,
  turn: number,
  stepIndex: number,
  step: PlannedStep,
  queue: QueueMarkers
): { toolCallId: string; toolName: string; input: unknown }[] {
  const bashId = bashCallId(turn, stepIndex);
  // A queued step's script waits, before it prints anything, until its message is queued and its
  // call moved: the move then always comes at the same point of the script.
  const waitForMove =
    step.move === "queued"
      ? `: > ${shellQuote(queue.queued)}\nuntil [ -e ${shellQuote(queue.moved)} ]; do sleep 0.01; done\n`
      : "";
  if (mode === "bashOnly") {
    // A late step's process waits, before its calls, until the driver saw the turn's stream end.
    const waitForRelease =
      step.move === "late"
        ? `until [ -e ${shellQuote(queue.released)} ]; do sleep 0.01; done\n`
        : "";
    return [
      {
        toolCallId: bashId,
        toolName: "bash",
        input: {
          command: waitForMove + waitForRelease + bashOnlyScript(step),
          description: step.echo,
          ...(step.move === "background" || step.move === "late" ? { async_after_ms: 0 } : {}),
        },
      },
    ];
  }
  return [
    {
      toolCallId: bashId,
      toolName: "bash",
      input: {
        script: `${waitForMove}echo ${shellQuote(step.echo)}`,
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

/**
 * The files of a queued step: its script creates `queued` (a message is queued now), and waits
 * for `moved`, which the driver creates once the call's result (the move) reached the stream. A
 * late step's script waits for `released`, which the driver creates after the turn's stream end.
 */
interface QueueMarkers {
  bashId: string;
  queued: string;
  moved: string;
  released: string;
}

function streamOf(chunks: LanguageModelV3StreamPart[]) {
  return { stream: simulateReadableStream({ chunks }) };
}

function toolStepChunks(
  calls: { toolCallId: string; toolName: string; input: unknown }[]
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

/** One Anthropic Messages request body, as Xum's cache-control wrapper sent it. */
export interface WireBody {
  system?: unknown;
  tools?: unknown;
  messages: unknown[];
}

function sse(events: Record<string, unknown>[]): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

/** The SSE events of one scripted step: tool_use blocks, or a text answer. */
function anthropicStepEvents(
  next: { text: string } | { calls: ReturnType<typeof stepToolCalls> }
): Record<string, unknown>[] {
  const blocks =
    "text" in next
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: next.text } },
          { type: "content_block_stop", index: 0 },
        ]
      : next.calls.flatMap((call, index) => [
          {
            type: "content_block_start",
            index,
            content_block: {
              type: "tool_use",
              id: call.toolCallId,
              name: call.toolName,
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
          },
          { type: "content_block_stop", index },
        ]);
  return [
    {
      type: "message_start",
      message: {
        id: "msg",
        type: "message",
        role: "assistant",
        model: MODEL_ID,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    ...blocks,
    {
      type: "message_delta",
      delta: { stop_reason: "text" in next ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ];
}

/**
 * The real AI SDK Anthropic provider over a scripted Messages endpoint: each request body, after
 * Xum's wire cache-control wrapper (the bytes Anthropic hashes for caching), goes to `bodies`.
 */
function scriptedAnthropic(
  bodies: WireBody[],
  nextStep: () => Promise<{ text: string } | { calls: ReturnType<typeof stepToolCalls> }>
) {
  const scripted = (async (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as WireBody);
    const events = anthropicStepEvents(await nextStep());
    return new Response(sse(events), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  return createAnthropic({
    apiKey: "test-key",
    baseURL: "http://scripted.invalid/v1",
    fetch: wrapFetchWithAnthropicCacheControl(scripted, "1h"),
  })(MODEL_ID);
}

/**
 * The media parts of one request's prompt, as `mediaType:filename:length`, wherever the request
 * carries them: a message's file parts (where the step's media extraction puts attach_file's media
 * and a bash result's attachments) and the media a tool result keeps inline (flat mode's MCP
 * image, as mcpToModelOutput converts it, live and on rebuild).
 */
function promptMedia(prompt: LanguageModelV3Prompt): string[] {
  const media: string[] = [];
  const add = (mediaType: string, filename: string | undefined, data: unknown) =>
    media.push(
      `${mediaType}:${filename ?? ""}:${(typeof data === "string" ? data : String(data)).length}`
    );
  for (const message of prompt) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "file") add(part.mediaType, part.filename, part.data);
      if (part.type !== "tool-result" || part.output.type !== "content") continue;
      for (const item of part.output.value) {
        if (item.type === "file-data") add(item.mediaType, item.filename, item.data);
      }
    }
  }
  return media;
}

// ---------------------------------------------------------------------------------------------
// One mode's run.
// ---------------------------------------------------------------------------------------------

/**
 * The line a task call has in the live transcript while its child runs: flat, the call's own card;
 * bash-only, its bridged call record (a start row the side log wrote before the call ran).
 */
function runningTaskCall(session: Session, taskId: string): CallView | null {
  const made = (toolName: string, input: unknown) =>
    toolName === "task" &&
    taskIdOf(String((input as { prompt?: unknown } | null)?.prompt)) === taskId;
  for (const row of toolRows(session.live.getDisplayedMessages())) {
    if (made(row.toolName, row.args)) return { call: taskId, tool: "task", status: row.status };
    const nested = row.nestedCalls?.find((call) => made(call.toolName, call.input));
    if (nested !== undefined) {
      return {
        call: taskId,
        tool: "task",
        status: getNestedToolStatus(nested.state, nested.output, false, nested.failed),
      };
    }
  }
  return null;
}

/** Faults a calibration injects into the run (a wrong production stand-in). */
export interface DriverFaults {
  /** Drop the side-log rows of this tool after each turn (a bridge that does not log them). */
  dropSideLogTool?: string;
  /** Find created tasks without the side log (a consumer of `task` rows only). */
  tasksWithoutSideLog?: boolean;
  /** Decide bash-only silent goal finishes with an interactive policy despite a headless session. */
  bashOnlyGoalPolicyInteractive?: boolean;
}

/** The tool policy of a headless session (src/cli/run.ts, src/node/acp/agent.ts). */
const HEADLESS_POLICY: ToolPolicy = [{ regex_match: "ask_user_question", action: "disable" }];

interface Session {
  mode: Mode;
  root: string;
  workspaceId: string;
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
  tasks: ReturnType<typeof fakeTaskService>;
  /**
   * Each task call's line on its card while its child runs, by task id: read when the child
   * starts, or at the first render after it if the line was not shown yet (in flat mode a call
   * can start before its card's event reached the transcript). Null: never shown.
   */
  whileRunning: Record<string, CallView | null>;
  goals: ReturnType<typeof fakeGoalService>;
  mcp: MCPClientHandle;
  /** AIService's emitter as the live side-log events travel it (turnRequestBuilder's emit). */
  bus: EventEmitter;
  /** The bridge-call events a sibling workspace's chat accepted: another chat's calls. */
  otherWorkspaceEvents: number;
  /** The live bridge-call events this chat applied, in order. */
  liveEvents: BridgeCallEvent[];
  notifications: string[];
  goalActions: string[];
  provider: ModelProvider;
  /** Each turn's wire request bodies (the scripted Anthropic provider only). */
  wire: WireBody[][];
}

/** "mock": MockLanguageModelV3; "anthropic": the real Anthropic provider over a scripted endpoint. */
export type ModelProvider = "mock" | "anthropic";

async function openSession(
  mode: Mode,
  faults: DriverFaults,
  provider: ModelProvider
): Promise<Session> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bash-only-parity-"));
  const config = new Config(root);
  const cwd = path.join(root, "project");
  await fs.mkdir(cwd, { recursive: true });
  await writeSkills(path.join(root, "home"));
  // The workspace's scratch dir, which turnRequestBuilder ensures before a turn (ensureScratchDir).
  await fs.mkdir(path.join(root, "scratch"), { recursive: true });
  await fs.writeFile(path.join(cwd, ATTACHMENT), Buffer.from(ONE_PIXEL_PNG, "base64"));
  await fs.writeFile(path.join(cwd, NOTES), "Release notes.\n");
  // Its own id: parallel sessions share /tmp/mux-bashes/<workspaceId>.
  const workspaceId = `parity-${path.basename(root).slice(-6)}`;
  const sessionDir = path.join(config.sessionsDir, workspaceId);
  await fs.mkdir(sessionDir, { recursive: true });
  const bridge =
    mode === "bashOnly"
      ? new XumToolBridgeService({
          xumHome: path.join(root, "home"),
          sideLog: { sessionsDir: config.sessionsDir },
          cliLaunch: {
            execPath: "bun",
            entry: path.join(REPO_ROOT, "src/cli/index.ts"),
            electron: false,
          },
        })
      : null;
  const session: Session = {
    mode,
    root,
    cwd,
    sessionDir,
    config,
    history: openHistory(config),
    bridge,
    backgroundProcesses: new BackgroundProcessManager(path.join(root, "bg")),
    workspaceId,
    live: new StreamingMessageAggregator(new Date(0).toISOString(), workspaceId),
    nextSequence: 0,
    requestMedia: [],
    errors: [],
    faults,
    tasks: fakeTaskService((taskId) => {
      session.whileRunning[taskId] = runningTaskCall(session, taskId);
    }),
    whileRunning: {},
    goals: fakeGoalService(),
    mcp: await createMCPClient({
      transport: new StdioClientTransport({ command: "bun", args: [MCP_FIXTURE], stderr: "pipe" }),
    }),
    bus: new EventEmitter(),
    otherWorkspaceEvents: 0,
    liveEvents: [],
    notifications: [],
    goalActions: [],
    provider,
    wire: [],
  };
  // Each chat's listener, as AgentSession forwards AIService events: it skips another
  // workspace's. This chat applies the event as WorkspaceStore's "bridge-call" handler does.
  const forward = (workspaceId: string, handler: (event: BridgeCallEvent) => void) =>
    session.bus.on("bridge-call", (payload: unknown) => {
      if (
        typeof payload === "object" &&
        payload !== null &&
        "workspaceId" in payload &&
        payload.workspaceId !== workspaceId
      ) {
        return;
      }
      handler(payload as BridgeCallEvent);
    });
  forward(workspaceId, (event) => {
    session.liveEvents.push(event);
    applyLive(session, event);
  });
  forward(`${workspaceId}-sibling`, () => {
    session.otherWorkspaceEvents += 1;
  });
  return session;
}

/**
 * Whether the run feeds the browser consumers: the consumer runs do; the wire run records only
 * request bytes, which no browser code builds, so a browser fault cannot change its trace.
 */
function readsConsumers(session: Session): boolean {
  return session.provider === "mock";
}

/** WorkspaceStore's "bridge-call" handler, then the render that follows it. */
function applyLive(session: Session, event: BridgeCallEvent): void {
  if (!readsConsumers(session)) return;
  guarded(session, () => {
    session.live.handleBridgeCall(event);
    render(session);
  });
}

/** As the UI renders after each chat event: its reads fill the aggregator's caches. */
function render(session: Session): void {
  session.live.getDisplayedMessages();
  session.live.getCurrentTodos();
  for (const [taskId, line] of Object.entries(session.whileRunning)) {
    if (line === null) session.whileRunning[taskId] = runningTaskCall(session, taskId);
  }
}

/** Runs a consumer's handler; a throw is the run's error, as the law reports it. */
function guarded(session: Session, apply: () => void): void {
  try {
    apply();
  } catch (error) {
    session.errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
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
  await session.mcp.close();
  await fs.rm(path.join(os.tmpdir(), "mux-bashes", session.workspaceId), {
    recursive: true,
    force: true,
  });
  await session.backgroundProcesses.terminateAll();
  await session.bridge?.stop();
  await fs.rm(session.root, { recursive: true, force: true });
}

const AGENT_REPORT_SCHEMA = {
  type: "object",
  properties: { reportMarkdown: { type: "string" }, title: { type: "string" } },
  required: ["reportMarkdown", "title"],
  additionalProperties: false,
};

function toolConfig(
  session: Session,
  plan: SessionPlan,
  tempDir: string,
  queued: () => boolean
): ToolConfiguration {
  const runtime = new LocalRuntime(session.cwd);
  // The fakes stand in for services whose state no consumer of this oracle reads.
  return {
    cwd: session.cwd,
    runtime,
    runtimeTempDir: tempDir,
    workspaceId: session.workspaceId,
    workspaceSessionDir: session.sessionDir,
    sessionLocks: nodeSessionLocks,
    backgroundProcessManager: session.backgroundProcesses,
    bashVariant: session.mode === "bashOnly" ? "bashOnly" : "flat",
    hasQueuedMessages: queued,
    xumScope: { type: "global", xumHome: path.join(session.root, "home") },
    trusted: true,
    experiments: { tokenBudget: true },
    isSubagent: true,
    // agent_report exists only for a task with an output schema: this one takes the report the
    // plan's agent_report calls send.
    workflowAgentOutputSchema: AGENT_REPORT_SCHEMA,
    // Vitest runs on Node, which cannot start the TypeScript schema-check worker: these are the
    // checks the worker runs (runJsonSchemaCheckTask), on this thread.
    jsonSchemaChecker: inThreadJsonSchemaChecker,
    contextBudgetRolloverAvailable: !plan.rolloverOff,
    desktopNotifications: { show: () => Promise.resolve({ success: false }) },
    taskService: session.tasks,
    workspaceTurnManager: {},
    goalService: session.goals,
    goalToolContext: { agentId: "exec" },
    historyService: session.history,
    // The workspace's own scratch dir, where `xum tool` saves media it prints.
    xumEnv: { XUM_SCRATCH_DIR: path.join(session.root, "scratch") },
  } as unknown as ToolConfiguration;
}

async function appendRow(session: Session, message: MuxMessage): Promise<void> {
  const sequenced: MuxMessage = {
    ...message,
    metadata: { ...message.metadata, historySequence: session.nextSequence },
  };
  const result = await session.history.appendToHistory(session.workspaceId, sequenced);
  if (!result.success) throw new Error(result.error);
  session.nextSequence += 1;
  if (readsConsumers(session)) {
    session.live.handleMessage({
      ...sequenced,
      type: "message",
    } as unknown as WorkspaceChatMessage);
  }
}

async function readHistory(history: HistoryService, workspaceId: string): Promise<MuxMessage[]> {
  const result = await history.getHistoryFromLatestBoundary(workspaceId);
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/**
 * Waits until every background bash call of the workspace exited, so its `xum tool` calls ended.
 * The manager notices an exit when it lists its processes, so this lists them until none runs.
 */
async function backgroundSettled(session: Session, waiting = 0): Promise<void> {
  const deadline = Date.now() + 30_000;
  // `waiting`: late steps' processes, which wait for the stream's end and so still run.
  const running = async () =>
    (await session.backgroundProcesses.list(session.workspaceId)).filter(
      (process) => process.status === "running"
    ).length > waiting;
  while (await running()) {
    if (Date.now() > deadline) throw new Error("a background bash call did not exit");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function triggerRow(turn: number, trigger: TurnTrigger, calls: CallIds): MuxMessage {
  if (trigger.kind === "user") return createMuxMessage(`user-${turn}`, "user", trigger.text);
  if (trigger.kind === "goal-continuation") {
    return createMuxMessage(`user-${turn}`, "user", "Continue toward the goal.", {
      synthetic: true,
    });
  }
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
    triggerRow(turnIndex, turn.trigger, callIds(plan, session.mode, records))
  );

  let queue: QueueMarkers | null = null;
  const tempDir = path.join(session.root, `turn-${turnIndex}`);
  await fs.mkdir(tempDir, { recursive: true });
  const config = toolConfig(
    session,
    plan,
    tempDir,
    () => queue !== null && existsSync(queue.queued)
  );
  const turnBridge = session.bridge?.forTurn({
    workspaceId: session.workspaceId,
    messageId,
    agentId: "exec",
    // As turnRequestBuilder does: every side-log append goes out live, on the event's channel.
    emitBridgeCall: (call) => {
      const event = bridgeCallLiveEvent(session.workspaceId, call);
      session.bus.emit(event.type, event);
    },
  });
  if (turnBridge) config.xumToolBridge = turnBridge.bash;
  const mcpTools = Object.fromEntries(
    Object.entries(wrapMCPTools(await session.mcp.tools())).map(([name, tool]) => [
      `fixture_${name}`,
      tool,
    ])
  );
  const all = await getToolsForModel(
    MODEL_STRING,
    config,
    session.workspaceId,
    new InitStateManager(session.config),
    undefined,
    mcpTools
  );
  const kit: Record<string, Tool> = { bash: all.bash };
  for (const name of SESSION_TOOLS) kit[name] = all[name];
  if (plan.headless) delete kit.ask_user_question;
  const split = splitBashOnlyTools(session.mode === "bashOnly" ? "bashOnly" : "flat", kit, {
    switchableAgents: undefined,
    effectiveToolPolicy: undefined,
  });
  if (split.bridged) turnBridge?.publishTools(split.bridged);

  const history = await readHistory(session.history, session.workspaceId);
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
    workspaceId: session.workspaceId,
  });
  const historySequence = session.nextSequence;
  await session.history.appendToHistory(session.workspaceId, {
    id: messageId,
    role: "assistant",
    metadata: { historySequence, partial: true, model: MODEL_STRING },
    parts: [],
  });
  session.nextSequence += 1;

  let streamEnd: StreamEndEvent | undefined;
  const streamManager = createStreamManagerForTests(session.history, {
    eventSink: (event) => {
      if (event.type === "stream-end") streamEnd = event as unknown as StreamEndEvent;
      // A queued step's call returned (moved): its script may go on.
      if (
        event.type === "tool-call-end" &&
        queue !== null &&
        (event as { toolCallId?: unknown }).toolCallId === queue.bashId
      ) {
        writeFileSync(queue.moved, "");
      }
      if (!readsConsumers(session)) return;
      guarded(session, () => {
        applyWorkspaceChatEventToAggregator(session.live, event as unknown as WorkspaceChatMessage);
        render(session);
      });
    },
  });
  let request = 0;
  // A holder: the step closure sets it, so its type is not narrowed to its initial null.
  const late: { markers: QueueMarkers | null } = { markers: null };
  /** The model's next step: its calls, or the turn's final text once the steps ran out. */
  const nextStep = async (): Promise<
    { text: string } | { calls: ReturnType<typeof stepToolCalls> }
  > => {
    const stepIndex = request;
    request += 1;
    // The previous step's background calls end before the model's next step, so both modes
    // make the session's calls in the same order.
    await backgroundSettled(session, late.markers === null ? 0 : 1);
    const step = turn.steps[stepIndex];
    if (step === undefined) return { text: turn.finalText };
    const markers = {
      bashId: bashCallId(turnIndex, stepIndex),
      queued: path.join(tempDir, `queued-${stepIndex}`),
      moved: path.join(tempDir, `moved-${stepIndex}`),
      released: path.join(session.root, `released-${turnIndex}-${stepIndex}`),
    };
    queue = step.move === "queued" ? markers : null;
    if (step.move === "late" && session.mode === "bashOnly") late.markers = markers;
    return { calls: stepToolCalls(session.mode, turnIndex, stepIndex, step, markers) };
  };
  const wire: WireBody[] = [];
  session.wire.push(wire);
  const model =
    session.provider === "anthropic"
      ? scriptedAnthropic(wire, nextStep)
      : new MockLanguageModelV3({
          doStream: async (options) => {
            session.requestMedia.push(promptMedia(options.prompt));
            const next = await nextStep();
            return streamOf(
              "text" in next ? textStepChunks(next.text) : toolStepChunks(next.calls)
            );
          },
        });
  const streamToken = streamManager.generateStreamToken();
  const executionScope = { workspaceId: session.workspaceId, messageId, token: streamToken };
  const started = await streamManager.startStream({
    workspaceId: session.workspaceId,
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
  // The stream ended (the UI rendered its end): a late step's process makes its calls now.
  if (late.markers !== null) writeFileSync(late.markers.released, "");
  await backgroundSettled(session);
  if (turn.trigger.kind === "goal-continuation" && streamEnd !== undefined) {
    // As AgentSession decides at a goal continuation's stream end, with the session's policy.
    const interactive =
      !plan.headless ||
      (session.mode === "bashOnly" && session.faults.bashOnlyGoalPolicyInteractive === true);
    session.goalActions.push(
      silentContinuationGoalAction(
        streamEnd,
        hasNoInteractiveUser(false, interactive ? undefined : HEADLESS_POLICY)
      )
    );
  }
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

async function readConsumers(
  session: Session,
  plan: SessionPlan,
  aggregator: StreamingMessageAggregator,
  messages: MuxMessage[],
  bridged: BridgedCallsByBashCall,
  ids: CallIds
): Promise<ConsumerState> {
  const displayed = aggregator.getDisplayedMessages();
  const calls: CallView[] = [];
  const bashCards: BashCardView[] = [];
  for (const row of toolRows(displayed)) {
    if (row.toolName !== "bash") {
      calls.push({
        call: ids.callOf(row.toolCallId),
        tool: row.toolName,
        status: row.status,
        result: shownResult(session, row.toolName, row.result),
        timed: typeof row.timestamp === "number",
      });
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
        // The joined record's status by the nested-call rule (mcpAppViewsStore reads nested calls
        // by it); no bash-only card shows it since the bash card stopped listing its calls.
        status: getNestedToolStatus(
          nested.state,
          nested.output,
          row.status === "interrupted",
          nested.failed
        ),
        result: shownResult(session, nested.toolName, nested.output),
        timed: typeof nested.timestamp === "number",
      });
    }
  }
  return {
    calls,
    bashCards,
    todos: aggregator.getCurrentTodos(),
    // The rows the question dock shows: what it reads of each, with the call named. Of the
    // result it reads ui_only; the summary is what the model read (bash-only: what bash printed).
    openQuestions: findOpenAskUserQuestions(session.workspaceId, displayed).map((row) => ({
      call: ids.callOf(row.toolCallId),
      args: row.args,
      result: getToolOutputUiOnly(row.result) ?? null,
      status: row.status,
      isPartial: row.isPartial,
      historySequence: row.historySequence,
      historyId: row.historyId,
      hasId: typeof row.id === "string" && row.id.length > 0,
      timed: typeof row.timestamp === "number",
    })),
    otherWorkspaceEvents: session.otherWorkspaceEvents,
    loadedSkills: aggregator.getLoadedSkills().map((skill) => skill.name),
    backendLoadedSkills: extractLoadedSkillSnapshotsFromMessages(messages, bridged).map(
      (snapshot) => snapshot.name
    ),
    newContextRequested: hasUnconsumedNewContextRequest(messages),
    requestMedia: [...session.requestMedia],
    storedMedia: storedMediaOf(messages),
    agentReport: await agentReportOf(messages, bridged),
    whileRunning: { ...session.whileRunning },
    createdTasks: plannedTaskIds(plan).filter((taskId) =>
      messages.some((message) =>
        createsTask(
          message,
          taskId,
          session.faults.tasksWithoutSideLog ? NO_BRIDGED_CALLS : bridged
        )
      )
    ),
    goal: session.goals.current(),
    goalActions: [...session.goalActions],
    notifications: [...session.notifications],
  };
}

/**
 * Each assistant message's stored media groups (ConsumerState.storedMedia), as
 * `mediaType:name:length`: a group per step that stores media for the next request. Flat: the
 * media of the results after the step's bash call (attach_file's and an MCP tool's); bash-only: a
 * bash result's attachments, a group wherever the result has the field.
 */
function storedMediaOf(messages: readonly MuxMessage[]): string[][][] {
  const describe = (entry: unknown) => {
    const media = entry as { mediaType?: unknown; filename?: unknown; data?: unknown } | null;
    return media === null || typeof media !== "object"
      ? String(media)
      : `${String(media.mediaType)}:${String(media.filename)}:${String(media.data).length}`;
  };
  const groupsOf = (message: MuxMessage): string[][] => {
    const groups: string[][] = [];
    let flatGroup: string[] = [];
    const closeFlatGroup = () => {
      if (flatGroup.length > 0) groups.push(flatGroup);
      flatGroup = [];
    };
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool" || part.state !== "output-available") continue;
      const output = part.output as { value?: unknown; attachments?: unknown } | null;
      if (part.toolName === "bash") {
        closeFlatGroup();
        if (Array.isArray(output?.attachments)) {
          groups.push((output.attachments as unknown[]).map(describe));
        }
      } else if (Array.isArray(output?.value)) {
        flatGroup.push(
          ...(output.value as unknown[])
            .filter((entry) => (entry as { type?: unknown } | null)?.type === "media")
            .map(describe)
        );
      }
    }
    closeFlatGroup();
    return groups;
  };
  return messages.filter((message) => message.role === "assistant").map(groupsOf);
}

/** A value with the session's own temp root and workspace named, as each run has its own. */
function sessionNeutral(session: Session, value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replaceAll(session.root, "<root>")
      .replaceAll(session.workspaceId, "<workspace>")
  ) as unknown;
}

/**
 * The result a call's card shows, less the text only the model reads: a question's `summary`
 * is what bash prints in bash-only (an allowed difference), and there it names the bridge's
 * call id, which the answer message uses.
 */
function shownResult(session: Session, toolName: string, result: unknown): unknown {
  const neutral = sessionNeutral(session, result ?? null);
  if (toolName !== "ask_user_question" || neutral === null || typeof neutral !== "object") {
    return neutral;
  }
  const { summary: _modelText, ...shown } = neutral as Record<string, unknown>;
  return shown;
}

/** The report TaskService takes from the last assistant message's agent_report calls. */
async function agentReportOf(
  messages: readonly MuxMessage[],
  bridged: BridgedCallsByBashCall
): Promise<unknown> {
  const last = messages.findLast((message) => message.role === "assistant");
  if (last === undefined) return null;
  const parts = await reportPartsOf({ messageId: last.id, parts: last.parts }, () =>
    Promise.resolve(bridged)
  );
  return findLatestAgentReportOutcomeInParts(parts);
}

function plannedTaskIds(plan: SessionPlan): string[] {
  return plan.turns.flatMap((turn) =>
    turn.steps.flatMap((step) =>
      step.calls.flatMap((call) =>
        call.tool === "task" ? [taskIdOf(String(call.input.prompt))] : []
      )
    )
  );
}

async function liveCheckpoint(session: Session, plan: SessionPlan): Promise<ConsumerState> {
  const messages = await readHistory(session.history, session.workspaceId);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  return readConsumers(
    session,
    plan,
    session.live,
    messages,
    bridgeCallsByBashCall(records),
    callIds(plan, session.mode, records)
  );
}

/** The side-log records a replay sends with its rows (AgentSession.replayBridgeCalls). */
function recordsOfRows(
  records: readonly BridgeCallRecord[],
  rows: readonly MuxMessage[]
): BridgeCallRecord[] {
  const ids = new Set(rows.map((row) => row.id));
  return records.filter((record) => ids.has(record.messageId));
}

/** A full replay, as WorkspaceStore applies one at caught-up: the records, then the rows. */
function applyFullReplay(
  aggregator: StreamingMessageAggregator,
  messages: MuxMessage[],
  records: readonly BridgeCallRecord[]
): void {
  aggregator.loadBridgeCalls(recordsOfRows(records, messages));
  aggregator.loadHistoricalMessages(messages, false, { mode: "replace" });
  aggregator.replayStreamingBridgeCalls();
  aggregator.pruneBridgeCalls();
}

/**
 * A reconnect: the live events delivered again, newest first (handleBridgeCall's contract: a
 * reconnect can deliver an event twice, and a call's start after its end), then a full replay
 * into the live aggregator, which holds the session's state.
 */
async function reconnectCheckpoints(
  session: Session,
  plan: SessionPlan
): Promise<ModeRun["checkpoints"]> {
  const messages = await readHistory(session.history, session.workspaceId);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  const bridged = bridgeCallsByBashCall(records);
  const ids = callIds(plan, session.mode, records);
  for (const event of [...session.liveEvents].reverse()) applyLive(session, structuredClone(event));
  const redelivered = await readConsumers(session, plan, session.live, messages, bridged, ids);
  guarded(session, () => {
    applyFullReplay(session.live, messages, records);
    render(session);
  });
  return [
    { checkpoint: "redelivered", state: redelivered },
    {
      checkpoint: "reconnect",
      state: await readConsumers(session, plan, session.live, messages, bridged, ids),
    },
  ];
}

/**
 * A reload: a fresh HistoryService over the same files, and a fresh aggregator from replay. After
 * a compaction, also the older page the user scrolls to (WorkspaceStore's loadMore: the page's
 * records, then its rows).
 */
async function reloadCheckpoints(
  session: Session,
  plan: SessionPlan
): Promise<ModeRun["checkpoints"]> {
  const fresh = openHistory(session.config);
  const messages = await readHistory(fresh, session.workspaceId);
  const records = session.mode === "bashOnly" ? await readBridgeCalls(session.sessionDir) : [];
  const aggregator = new StreamingMessageAggregator(new Date(0).toISOString(), session.workspaceId);
  applyFullReplay(aggregator, messages, records);
  const bridged = bridgeCallsByBashCall(records);
  const ids = callIds(plan, session.mode, records);
  const checkpoints: ModeRun["checkpoints"] = [
    {
      checkpoint: "reload",
      state: await readConsumers(session, plan, aggregator, messages, bridged, ids),
    },
  ];
  if (plan.compactBefore === null) return checkpoints;
  const all: MuxMessage[] = [];
  const read = await fresh.iterateFullHistory(session.workspaceId, "forward", (chunk) => {
    all.push(...chunk);
  });
  if (!read.success) throw new Error(read.error);
  const shown = new Set(messages.map((message) => message.id));
  const older = all.filter((message) => !shown.has(message.id));
  // As getHistoryLoadMoreWithBridgeCalls: the records of the page's bash-only rows, and no
  // records field when there are none.
  const bashOnlyRows = older.filter((message) => message.metadata?.toolMode === "bashOnly");
  const pageRecords = recordsOfRows(records, bashOnlyRows);
  aggregator.loadBridgeCalls(pageRecords.length === 0 ? undefined : pageRecords);
  aggregator.loadHistoricalMessages(older, false, { mode: "append", skipDerivedState: true });
  checkpoints.push({
    checkpoint: "older page",
    state: await readConsumers(session, plan, aggregator, messages, bridged, ids),
  });
  return checkpoints;
}

/**
 * The browser the aggregator notifies through: a Notification that records each title. Both modes
 * run with it, so the live aggregator's notify results show the same way.
 */
function installBrowser(notifications: string[]): () => void {
  const holder = globalThis as { window?: unknown };
  const previous = holder.window;
  class RecordingNotification {
    static permission = "granted";
    static requestPermission = () => Promise.resolve("granted");
    onclick: (() => void) | null = null;
    constructor(title: string) {
      notifications.push(title);
    }
  }
  holder.window = {
    Notification: RecordingNotification,
    focus: () => undefined,
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  return () => {
    if (previous === undefined) delete holder.window;
    else holder.window = previous;
  };
}

export async function runMode(
  plan: SessionPlan,
  mode: Mode,
  faults: DriverFaults = {}
): Promise<ModeRun> {
  const session = await openSession(mode, faults, "mock");
  const checkpoints: ModeRun["checkpoints"] = [];
  const restoreBrowser = installBrowser(session.notifications);
  try {
    for (let turnIndex = 0; turnIndex < plan.turns.length; turnIndex += 1) {
      if (plan.compactBefore === turnIndex) await appendCompactionBoundary(session, 1);
      await runTurn(session, plan, turnIndex);
      checkpoints.push({
        checkpoint: `turn ${turnIndex}`,
        state: await liveCheckpoint(session, plan),
      });
    }
    checkpoints.push(...(await reconnectCheckpoints(session, plan)));
    checkpoints.push(...(await reloadCheckpoints(session, plan)));
  } catch (error) {
    session.errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  } finally {
    restoreBrowser();
    await closeSession(session);
  }
  return { mode, checkpoints, errors: session.errors };
}

/**
 * The bash-only run of the plan on the real Anthropic provider, then one more turn on a fresh
 * HistoryService (a reload), so every turn of the plan, the last one included, is followed by a
 * request rebuilt from chat.jsonl.
 */
export async function runWire(plan: SessionPlan): Promise<WireRun> {
  const session = await openSession("bashOnly", {}, "anthropic");
  const probe: PlannedTurn = {
    trigger: { kind: "user", text: "Carry on." },
    steps: [],
    finalText: "Ok.",
  };
  const withProbe: SessionPlan = { ...plan, turns: [...plan.turns, probe] };
  const restoreBrowser = installBrowser(session.notifications);
  try {
    for (let turnIndex = 0; turnIndex < withProbe.turns.length; turnIndex += 1) {
      if (plan.compactBefore === turnIndex) await appendCompactionBoundary(session, 1);
      if (turnIndex === plan.turns.length) session.history = openHistory(session.config);
      await runTurn(session, withProbe, turnIndex);
    }
  } catch (error) {
    session.errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  } finally {
    restoreBrowser();
    await closeSession(session);
  }
  return {
    turns: canonicalTimings(
      JSON.parse(canonicalVolatile(JSON.stringify(session.wire), session)) as WireBody[][]
    ),
    errors: session.errors,
  };
}

/**
 * The run's volatile values (the session's temp paths and ids, bridged call ids, process ids and
 * names) as placeholders numbered per kind by first appearance, so two runs of one plan record the
 * same bytes while equal values stay equal and different ones stay different within a run.
 */
function canonicalVolatile(json: string, session: Session): string {
  const placeholder = placeholders();
  return json
    .replaceAll(session.root, "<root>")
    .replaceAll(session.workspaceId, "<workspace>")
    .replace(/xum-tool-[A-Za-z0-9]+/g, (match) => placeholder("scratch", match))
    .replace(/xumtool-[0-9a-f-]+/g, (match) => placeholder("call", match))
    .replace(/[\w-]+ \((\d+)\)/g, (match) => placeholder("process", match));
}

/** Names values `<kind><n>`, n counting the kind's distinct values in order of appearance. */
function placeholders(): (kind: string, value: string) => string {
  const seen = new Map<string, string>();
  const counts = new Map<string, number>();
  return (kind, value) => {
    const key = `${kind}:${value}`;
    let name = seen.get(key);
    if (name === undefined) {
      const count = counts.get(kind) ?? 0;
      counts.set(kind, count + 1);
      name = `<${kind}${count}>`;
      seen.set(key, name);
    }
    return name;
  };
}

/**
 * A bash result's duration and pid, named per tool result: whether two calls took equally long
 * depends on timing, so numbering them across calls would not repeat, while within one call's
 * result a live and a rebuilt copy that differ still differ. A number stays a number, so the JSON
 * inside a tool result stays valid.
 */
function canonicalTimings(turns: WireBody[][]): WireBody[][] {
  const seen = new Map<string, number>();
  const counts = new Map<string, number>();
  const ordinal = (scope: string, value: string) => {
    let n = seen.get(`${scope}:${value}`);
    if (n === undefined) {
      n = counts.get(scope) ?? 0;
      counts.set(scope, n + 1);
      seen.set(`${scope}:${value}`, n);
    }
    return n;
  };
  const named = (toolUseId: string, text: string) =>
    text.replace(
      /(wall_duration_ms|"pid|\\"pid)(\\*"):(\d+)/g,
      (_match, key: string, quote: string, value: string) =>
        `${key}${quote}:${ordinal(`${toolUseId}\u0000${key}`, value)}`
    );
  const block = (entry: unknown): unknown => {
    if (entry === null || typeof entry !== "object") return entry;
    const result = entry as { type?: unknown; tool_use_id?: unknown; content?: unknown };
    if (result.type !== "tool_result" || typeof result.tool_use_id !== "string") return entry;
    const id = result.tool_use_id;
    const content =
      typeof result.content === "string"
        ? named(id, result.content)
        : Array.isArray(result.content)
          ? result.content.map((part: unknown) =>
              part !== null && typeof part === "object" && "text" in part
                ? { ...part, text: named(id, String(part.text)) }
                : part
            )
          : result.content;
    return { ...result, content };
  };
  return turns.map((bodies) =>
    bodies.map((body) => ({
      ...body,
      messages: body.messages.map((message) => {
        const content = (message as { content?: unknown }).content;
        return Array.isArray(content)
          ? { ...(message as object), content: content.map(block) }
          : message;
      }),
    }))
  );
}
