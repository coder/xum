/**
 * The driver of the request-byte parity oracle (requestByteParity.oracle.ts). One chat runs turn
 * after turn through the real StreamManager, the real AI SDK provider (Anthropic Messages behind
 * Xum's wire cache-control wrapper, or OpenAI Responses) and a real HistoryService on a temp dir.
 * Each turn's first request is built the production way (assemblePromptPayload from what
 * StreamManager persisted, after commitPartial, as aiService does), and a fake fetch answers
 * every request from the plan's script, so nothing leaves the process. The driver records the
 * exact body of every request the SDK sent, the same history rebuilt by a fresh HistoryService
 * (a reload), and every build or stream error. It decides nothing.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Layer } from "effect";
import { anthropic as anthropicTools, createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { jsonSchema, tool, type LanguageModel, type Tool } from "ai";
import { Config } from "@/node/config";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { buildProviderOptions } from "@/common/utils/ai/providerOptions";
import { attachModelOnlyToolNotifications } from "@/common/utils/tools/internalToolResultFields";
import {
  WORKFLOW_RUN_CARD_DISPLAY_METADATA_TYPE,
  WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE,
  buildWorkflowRunCardMessage,
} from "@/common/utils/workflowRunMessages";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import type { HistoryRowWriter } from "@/node/services/historyRowRecords";
import { HistoryService } from "@/node/services/historyService";
import { mcpToModelOutput } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";
import { wrapFetchWithAnthropicCacheControl } from "@/node/services/providerModelFactory";
import { HostClockTag } from "@/node/services/di/hostClockLive";
import { createMemoryHost } from "@/node/services/hostFiles/memoryHostFiles.testHarness";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesMemory } from "@/node/services/sessionFiles/memorySessionFiles.testHarness";
import { SessionLocksMemory } from "@/node/services/sessionLocks/memorySessionLocks.testHarness";
import { buildSessionLocks } from "@/node/services/sessionLocks/buildSessionLocks.testHarness";
import type { StreamManager } from "@/node/services/streamManager";
import {
  createStreamManagerForTests,
  onTurnEngineEvent,
} from "@/node/services/streamManager.testHarness";
import {
  ToolCallDisplayRegistry,
  type ExecutionScope,
} from "@/node/services/toolCallDisplayRegistry";
import { withExecutionScope } from "@/node/services/tools/withExecutionScope";
import {
  assemblePromptPayload,
  persistInterruptedSentinelMarks,
  persistRequestContextAnchor,
} from "@/node/services/turnContextAssembler";
import type { TurnExecutionOptions } from "@/node/services/turnEngine/TurnEngine";
import type { ModelFallbackOptions } from "@/node/services/turnEngine/types";
import { replaceOrAppendMessageById } from "@/node/services/turnRequestBuilder";
import { Ok } from "@/common/types/result";
import { nodeClock, type HostClock } from "@/node/utils/hostClock";
import {
  HAND_EDITED_CALLS,
  HAND_EDITED_QUESTION,
  HAND_EDITED_TOOL,
  MODELS,
  SYSTEM,
  TOOL_KINDS,
  UNDEFINED_MCP_TOOL,
  WORKSPACE_ID,
  imageData,
  isSyntheticTrigger,
  legacyExchange,
  repliesOf,
  toolResultOf,
  type Legacy,
  type Reply,
  type ChatPlan,
  type StepPlan,
  type ToolKind,
  type TurnPlan,
  type Wire,
} from "./requestByteParityModel";

// A base URL from the host moves a route, and a host key must never reach a recorded request.
for (const name of [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_API_KEY",
]) {
  Reflect.deleteProperty(process.env, name);
}
// Reasoning-token backfill counts with the tokenizer; its worker loads only from a build (dist/),
// so the oracle counts the approximate way, which reaches no request byte.
process.env.XUM_APPROX_TOKENIZER = "1";
// The SDK warns about provider options it ignores; the oracle reads the body instead.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

// ---------------------------------------------------------------------------------------------
// The scripted provider: each request takes the next entry of the turn's script.
// ---------------------------------------------------------------------------------------------

/** What the fake provider answers to one request: the turn's reply, with the turn's index. */
export type ScriptEntry =
  | (Exclude<Reply, { kind: "error" }> & { turn: number })
  | Extract<Reply, { kind: "error" }>;

const encoder = new TextEncoder();

function sse(events: Record<string, unknown>[]): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

/** The Anthropic Messages stream of one step, in the order the plan produced its blocks. */
function anthropicEvents(entry: { step: StepPlan; turn: number }, finished: boolean) {
  const { step } = entry;
  const events: Record<string, unknown>[] = [
    {
      type: "message_start",
      message: {
        id: `msg_${entry.turn}_${step.index}`,
        type: "message",
        role: "assistant",
        model: MODELS.anthropic.modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ];
  let index = 0;
  const block = (start: Record<string, unknown>, deltas: Record<string, unknown>[]) => {
    events.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
    events.push({ type: "content_block_stop", index });
    index += 1;
  };
  for (const part of step.parts) {
    switch (part.type) {
      case "redacted":
        block({ type: "redacted_thinking", data: part.data }, []);
        break;
      case "thinking":
        if (part.signature == null) {
          // A Stop cut the stream inside this block (the plan puts nothing after it).
          events.push(
            {
              type: "content_block_start",
              index,
              content_block: { type: "thinking", thinking: "" },
            },
            {
              type: "content_block_delta",
              index,
              delta: { type: "thinking_delta", thinking: part.text },
            }
          );
          return events;
        }
        block({ type: "thinking", thinking: "" }, [
          { type: "thinking_delta", thinking: part.text },
          { type: "signature_delta", signature: part.signature },
        ]);
        break;
      case "text":
        block({ type: "text", text: "" }, [{ type: "text_delta", text: part.text }]);
        break;
      case "call":
        block({ type: "tool_use", id: part.call.id, name: part.call.kind, input: {} }, [
          { type: "input_json_delta", partial_json: JSON.stringify(part.call.input) },
        ]);
        break;
      case "search":
        block({ type: "server_tool_use", id: part.id, name: "web_search", input: {} }, [
          { type: "input_json_delta", partial_json: JSON.stringify({ query: part.query }) },
        ]);
        block(
          {
            type: "web_search_tool_result",
            tool_use_id: part.id,
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: part.encryptedContent,
                page_age: null,
              },
            ],
          },
          []
        );
        break;
    }
  }
  if (finished) {
    events.push(
      {
        type: "message_delta",
        delta: {
          stop_reason: step.parts.some((part) => part.type === "call") ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" }
    );
  }
  return events;
}

/** The OpenAI Responses stream of one step: one output item per block, in produced order. */
function openaiEvents(entry: { step: StepPlan; turn: number }, finished: boolean) {
  const { step } = entry;
  const responseId = `resp_${entry.turn}_${step.index}`;
  const events: Record<string, unknown>[] = [
    {
      type: "response.created",
      response: { id: responseId, created_at: 1, model: MODELS.openai.modelId },
    },
  ];
  let outputIndex = 0;
  // As OpenAI streams it: a message before the step's calls is commentary.
  const phase = step.parts.some((part) => part.type === "call") ? "commentary" : "final_answer";
  for (const part of step.parts) {
    if (part.type === "thinking") {
      const item = {
        type: "reasoning",
        id: part.itemId,
        encrypted_content: part.encryptedContent,
        summary: [],
      };
      events.push(
        { type: "response.output_item.added", output_index: outputIndex, item },
        {
          type: "response.reasoning_summary_part.added",
          item_id: part.itemId,
          output_index: outputIndex,
          summary_index: 0,
        },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: part.itemId,
          output_index: outputIndex,
          summary_index: 0,
          delta: part.text,
        },
        {
          type: "response.output_item.done",
          output_index: outputIndex,
          item: { ...item, summary: [{ type: "summary_text", text: part.text }] },
        }
      );
    } else if (part.type === "text") {
      events.push(
        {
          type: "response.output_item.added",
          output_index: outputIndex,
          item: { type: "message", id: part.itemId, role: "assistant", phase, content: [] },
        },
        {
          type: "response.output_text.delta",
          item_id: part.itemId,
          output_index: outputIndex,
          content_index: 0,
          delta: part.text,
        },
        {
          type: "response.output_item.done",
          output_index: outputIndex,
          item: {
            type: "message",
            id: part.itemId,
            role: "assistant",
            status: "completed",
            phase,
            content: [{ type: "output_text", text: part.text, annotations: [] }],
          },
        }
      );
    } else if (part.type === "call") {
      const itemId = `fc_${part.call.id}`;
      const args = JSON.stringify(part.call.input);
      const item = {
        type: "function_call",
        id: itemId,
        call_id: part.call.id,
        name: part.call.kind,
        arguments: "",
      };
      events.push(
        { type: "response.output_item.added", output_index: outputIndex, item },
        {
          type: "response.function_call_arguments.delta",
          item_id: itemId,
          output_index: outputIndex,
          delta: args,
        },
        {
          type: "response.output_item.done",
          output_index: outputIndex,
          item: { ...item, arguments: args, status: "completed" },
        }
      );
    } else {
      // Anthropic-only parts (redacted thinking, a native search) never reach an OpenAI plan.
      continue;
    }
    outputIndex += 1;
  }
  if (finished) {
    events.push({
      type: "response.completed",
      response: { id: responseId, usage: { input_tokens: 10, output_tokens: 3 } },
    });
  }
  return events;
}

/** A refusal: the response holds no block and stops for a refusal. */
function refusedEvents(wire: Wire, entry: { step: StepPlan; turn: number }) {
  const id = `${entry.turn}_${entry.step.index}_refused`;
  if (wire !== "anthropic") {
    return [
      {
        type: "response.created",
        response: { id: `resp_${id}`, created_at: 1, model: MODELS.openai.modelId },
      },
      {
        type: "response.incomplete",
        response: {
          id: `resp_${id}`,
          incomplete_details: { reason: "content_filter" },
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
    ];
  }
  return [
    {
      type: "message_start",
      message: {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        model: MODELS.anthropic.modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    {
      type: "message_delta",
      delta: { stop_reason: "refusal", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
}

/** The provider's model and the bodies of every request it received. */
interface ScriptedProvider {
  model: LanguageModel;
  /** The refusal fallback's model: another model object on the same script. */
  fallbackModel: LanguageModel;
  bodies: unknown[];
  script: (entries: ScriptEntry[]) => void;
  /** Settles when a `hang` entry's stream is open. */
  hung: () => Promise<void>;
}

function bodyText(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  throw new Error("scripted provider: a request without a JSON body");
}

/** True when an Anthropic body sends a thinking block that carries replay data. */
function sendsAnthropicThinking(body: unknown): boolean {
  const messages = (body as { messages?: { content?: unknown }[] }).messages ?? [];
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      (message.content as { type?: string; signature?: unknown }[]).some(
        (block) =>
          block.type === "redacted_thinking" ||
          (block.type === "thinking" && block.signature != null)
      )
  );
}

/**
 * What Anthropic answers 400 to before it reads a request's thinking, or null: a message with no
 * content (but a final assistant one), and a text block of only whitespace. The rules are the
 * ones sanitizeAssistantModelMessages cites: "all messages must have non-empty content except
 * for the optional final assistant message"; "Anthropic also rejects text content blocks that
 * contain only whitespace".
 */
function anthropicRejection(body: unknown): string | null {
  const messages = (body as { messages?: AnthropicMessage[] }).messages ?? [];
  for (const [i, message] of messages.entries()) {
    const optional = i === messages.length - 1 && message.role === "assistant";
    if (isEmpty(message.content) && !optional) {
      return `messages.${i}: all messages must have non-empty content except for the optional final assistant message`;
    }
    const j = Array.isArray(message.content) ? message.content.findIndex(isBlankText) : -1;
    if (j !== -1) {
      return `messages.${i}.content.${j}: text content blocks must contain non-whitespace text`;
    }
  }
  return null;
}

interface AnthropicMessage {
  role?: string;
  content?: string | { type?: string; text?: unknown }[];
}

const isEmpty = (content: AnthropicMessage["content"]): boolean =>
  content === undefined || content.length === 0;

const isBlankText = (block: { type?: string; text?: unknown }): boolean =>
  block.type === "text" && typeof block.text === "string" && block.text.trim() === "";

/** A provider error reply the SDK reads at once (no retry wait on the wall clock). */
const errorReply = (status: number, message: string): Response =>
  new Response(
    JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
    {
      status,
      // The SDK's retry waits what the reply asks (2 s and 4 s otherwise): no wall clock.
      headers: { "content-type": "application/json", "retry-after-ms": "0" },
    }
  );

function createScriptedProvider(wire: Wire): ScriptedProvider {
  const bodies: unknown[] = [];
  let queue: ScriptEntry[] = [];
  // The signature rejection a repair answers, until the repaired request arrives.
  let rejected: Extract<ScriptEntry, { kind: "error" }> | null = null;
  let onHung: () => void = () => undefined;
  let hungPromise = Promise.resolve();
  const eventsFor = wire === "anthropic" ? anthropicEvents : openaiEvents;
  const stream = (text: string) =>
    new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  const baseFetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const sent = JSON.parse(bodyText(init)) as unknown;
    bodies.push(sent);
    // A request Anthropic refuses as malformed answers 400 and uses no entry of the script, so
    // the turn ends where its plan says it goes on.
    const malformed = wire === "anthropic" ? anthropicRejection(sent) : null;
    if (malformed !== null) return Promise.resolve(errorReply(400, malformed));
    // A signature repair strips every thinking block of the namespace ("Strip every block of
    // the namespace, not just the one the error names", StreamRetries.ts): a block it kept is
    // rejected again.
    const entry = rejected !== null && sendsAnthropicThinking(sent) ? rejected : queue.shift();
    if (entry === undefined) return Promise.reject(new Error("scripted provider: no entry left"));
    rejected = entry.kind === "error" && entry.repair ? entry : null;
    if (entry.kind === "error") return Promise.resolve(errorReply(entry.status, entry.message));
    if (entry.kind === "step") return Promise.resolve(stream(sse(eventsFor(entry, true))));
    if (entry.kind === "refused") return Promise.resolve(stream(sse(refusedEvents(wire, entry))));
    const signal = init?.signal;
    const head = sse(eventsFor(entry, false));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(head));
        const fail = () => controller.error(new DOMException("aborted", "AbortError"));
        if (signal?.aborted === true) fail();
        signal?.addEventListener("abort", fail, { once: true });
        onHung();
      },
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    );
  };
  const fetchImpl = baseFetch as typeof fetch;
  const createModel = (): LanguageModel =>
    wire === "anthropic"
      ? createAnthropic({
          apiKey: "test-key",
          baseURL: "http://scripted.invalid/v1",
          fetch: wrapFetchWithAnthropicCacheControl(fetchImpl, "1h"),
        })(MODELS.anthropic.modelId)
      : createOpenAI({
          apiKey: "test-key",
          baseURL: "http://scripted.invalid/v1",
          fetch: fetchImpl,
        }).responses(MODELS.openai.modelId);
  return {
    model: createModel(),
    fallbackModel: createModel(),
    bodies,
    script(entries) {
      queue = [...entries];
      hungPromise = new Promise<void>((resolve) => (onHung = resolve));
    },
    hung: () => hungPromise,
  };
}

// ---------------------------------------------------------------------------------------------
// Tools: one per kind, built the way production builds that kind of tool.
// ---------------------------------------------------------------------------------------------

const anyInput = jsonSchema<Record<string, unknown>>({
  type: "object",
  additionalProperties: true,
});

function toolOf(kind: ToolKind, registry: ToolCallDisplayRegistry): Tool {
  const result = toolResultOf(kind);
  switch (result.form) {
    case "throws":
      return tool({
        description: `${kind} tool`,
        inputSchema: anyInput,
        execute: (): Promise<unknown> => Promise.reject(new Error(result.message)),
      });
    case "notes":
      return tool({
        description: `${kind} tool`,
        inputSchema: anyInput,
        execute: () =>
          Promise.resolve(attachModelOnlyToolNotifications(result.value, result.notes)),
      });
    case "mcp": {
      // An MCP tool as mcpServerManager builds it: the client's raw tool inside wrapMCPTools.
      const raw = tool({
        description: `${kind} tool`,
        inputSchema: anyInput,
        execute: () => Promise.resolve(result.value),
        toModelOutput: mcpToModelOutput,
      });
      return wrapMCPTools(
        { [kind]: raw },
        {
          display: {
            connection: { key: "notion", transport: "http", origin: "https://mcp.example.com" },
            identity: result.identity ?? undefined,
            registry,
          },
        }
      )[kind];
    }
    case "plain":
      return tool({
        description: `${kind} tool`,
        inputSchema: anyInput,
        execute: () => Promise.resolve(result.value),
      });
  }
}

function toolsFor(plan: ChatPlan, registry: ToolCallDisplayRegistry): Record<string, Tool> {
  const kinds: ToolKind[] = plan.refusal ? [...TOOL_KINDS, UNDEFINED_MCP_TOOL] : [...TOOL_KINDS];
  const tools: Record<string, Tool> = Object.fromEntries(
    kinds.map((kind) => [kind, toolOf(kind, registry)])
  );
  const { wire } = plan;
  if (wire === "anthropic") {
    tools.web_search = anthropicTools.tools.webSearch_20250305({ maxUses: 1000 }) as Tool;
  }
  return tools;
}

// ---------------------------------------------------------------------------------------------
// The chat.
// ---------------------------------------------------------------------------------------------

interface Session {
  historyService: HistoryService;
  tempDir: string;
  next: number;
  clock: HostClock;
}

/**
 * StreamManager's clock. Each read is a second after the last, so the partial journal's 500 ms
 * throttle always writes at once instead of arming a debounce: the turn then waits on events,
 * never on the wall clock. It moves only timestamps, which reach no request byte.
 */
function steppingClock(): HostClock {
  let now = 1_700_000_000_000;
  return {
    nowMs: () => (now += 1_000),
    setTimer: (fn, ms, options) => nodeClock.setTimer(fn, ms, options),
  };
}

/**
 * A chat.jsonl write production refused (aiService fails the turn there): driveChat records it as
 * the turn's error and stops, so a law judges it instead of the run crashing.
 */
class HistoryWriteError extends Error {}

async function appendRow(session: Session, message: MuxMessage): Promise<void> {
  const result = await session.historyService.appendToHistory(WORKSPACE_ID, message);
  if (!result.success) throw new HistoryWriteError(`append ${message.id}: ${result.error}`);
  session.next = (message.metadata?.historySequence ?? session.next) + 1;
}

const userRow = (session: Session, text: string, parts?: MuxMessage["parts"]): MuxMessage =>
  createMuxMessage(
    `user-${session.next}`,
    "user",
    text,
    { timestamp: 1_000 + session.next, ...(isSyntheticTrigger(text) ? { synthetic: true } : {}) },
    parts
  );

async function appendUser(session: Session, turn: TurnPlan): Promise<void> {
  const image: MuxMessage["parts"] = [{ type: "file", mediaType: "image/png", url: imageData() }];
  await appendRow(session, userRow(session, turn.trigger, turn.image ? image : undefined));
}

/** The exchange an older Xum wrote, appended as it appended its rows (legacyExchange). */
async function appendLegacyExchange(session: Session, legacy: Legacy): Promise<void> {
  const exchange = legacyExchange(legacy);
  await appendRow(session, userRow(session, exchange.question));
  await appendRow(session, {
    id: `assistant-${session.next}`,
    role: "assistant",
    parts: exchange.parts as unknown as MuxMessage["parts"],
    metadata: {
      timestamp: 1_000 + session.next,
      model: MODELS.anthropic.modelString,
      ...exchange.metadata,
    },
  });
}

/**
 * A question and an assistant row whose MCP results Xum cannot read (HAND_EDITED_CALLS): one step
 * of parallel calls, each MCP call with the server mark its in-turn step persisted.
 */
async function appendUnreadableMcpExchange(session: Session, wire: Wire): Promise<void> {
  await appendRow(session, userRow(session, HAND_EDITED_QUESTION));
  const mcpServer = {
    connection: { key: "notion", transport: "http", origin: "https://mcp.example.com" },
    identity: { name: "Notion MCP", version: "1.0.0" },
    source: "response",
  };
  const parts = HAND_EDITED_CALLS.map((call) => ({
    type: "dynamic-tool",
    toolCallId: call.id,
    toolName: HAND_EDITED_TOOL,
    state: "output-available",
    input: {},
    output: call.output,
    ...(call.mcp ? { mcpServer } : {}),
  }));
  await appendRow(session, {
    id: `assistant-${session.next}`,
    role: "assistant",
    parts: parts as unknown as MuxMessage["parts"],
    metadata: {
      timestamp: 1_000 + session.next,
      model: MODELS[wire === "anthropic" ? "anthropic" : "openai"].modelString,
      stepStartPartIndices: [0],
    },
  });
}

/** The two rows a `/workflow` command writes, as WorkspaceService.appendWorkflowRunInvocation does. */
async function appendWorkflowCommand(session: Session): Promise<void> {
  const runId = `run-${session.next}`;
  const rawCommand = "/workflow ./review.js";
  const timestamp = 1_000 + session.next;
  await appendRow(
    session,
    createMuxMessage(`workflow-run-command-${runId}`, "user", rawCommand, {
      timestamp,
      muxMetadata: {
        type: WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE,
        rawCommand,
        commandPrefix: "/workflow",
        runId,
      },
    })
  );
  const card = buildWorkflowRunCardMessage(
    { scriptPath: "./review.js", args: {} },
    { runId, status: "completed", result: { ok: true } },
    timestamp
  );
  card.metadata = {
    timestamp,
    synthetic: true,
    uiVisible: true,
    muxMetadata: { type: WORKFLOW_RUN_CARD_DISPLAY_METADATA_TYPE, runId },
  };
  await appendRow(session, card);
}

async function readHistory(historyService: HistoryService): Promise<MuxMessage[]> {
  const result = await historyService.getHistoryFromLatestBoundary(WORKSPACE_ID);
  if (!result.success) throw new Error(`read history: ${String(result.error)}`);
  return result.data;
}

/** What one build of the request returned: the request and its view, or the error it threw. */
type Built =
  | {
      history: MuxMessage[];
      payload: Awaited<ReturnType<typeof assemblePromptPayload>>;
      view: unknown;
    }
  | { threw: string };

/** One chat.jsonl write a request record made, and whether it changed the row it wrote. */
export interface RowWrite {
  row: string;
  changed: boolean;
}

/**
 * The history's row writer, recording each write in `writes`: a write changes its row when the
 * row it writes differs from the row as read, or as an earlier write of this build left it.
 */
function recordingWriter(
  historyService: HistoryService,
  history: readonly MuxMessage[],
  writes: RowWrite[]
): HistoryRowWriter {
  const rows = new Map(history.map((row) => [row.id, JSON.stringify(row)]));
  return {
    updateHistory: (workspaceId, message) => {
      const written = JSON.stringify(message);
      writes.push({ row: message.id, changed: rows.get(message.id) !== written });
      rows.set(message.id, written);
      return historyService.updateHistory(workspaceId, message);
    },
  };
}

/**
 * Builds the turn's first request. A live build (`writes` is a list) also records what the
 * request sent before it goes out, as turnRequestBuilder does after every build: where the MCP
 * Apps context rode, and which partial rows the request sends [CONTINUE] after; each chat.jsonl
 * write those records make lands in `writes`. A throw there fails the build, as it fails the
 * request in production, and so does a payload the request cannot be read from.
 */
/** One build's request inputs beyond its history: the chat, its tools and its MCP Apps context. */
interface BuildInputs {
  plan: ChatPlan;
  tools: Record<string, Tool>;
  context: string | null;
}

/** The request for `history`, as turnRequestBuilder assembles it (for `modelString`). */
function assemble(
  history: MuxMessage[],
  inputs: BuildInputs,
  modelString: string = MODELS[inputs.plan.wire === "anthropic" ? "anthropic" : "openai"]
    .modelString
): ReturnType<typeof assemblePromptPayload> {
  const { plan, tools, context } = inputs;
  const provider = plan.wire === "anthropic" ? "anthropic" : "openai";
  return assemblePromptPayload({
    history,
    systemMessage: SYSTEM,
    tools,
    modelString,
    routeProvider: provider,
    providerForMessages: provider,
    effectiveThinkingLevel: plan.thinking ? "high" : "off",
    effectiveAgentId: "exec",
    toolNamesForSentinel: Object.keys(tools).sort(),
    ...(provider === "anthropic" ? { anthropicCacheTtl: "1h" as const } : {}),
    workspaceId: WORKSPACE_ID,
    ...(plan.tagIds ? { tagHistoryItemIds: true } : {}),
    ...(context !== null
      ? {
          requestContextMessage: createMuxMessage("mcp-app-context", "user", context, {
            synthetic: true,
          }),
        }
      : {}),
  });
}

async function build(
  historyService: HistoryService,
  inputs: BuildInputs,
  writes: RowWrite[] | null
): Promise<Built> {
  try {
    const history = await readHistory(historyService);
    const payload = await assemble(history, inputs);
    if (writes !== null) {
      const writer = recordingWriter(historyService, history, writes);
      await persistRequestContextAnchor(
        writer,
        WORKSPACE_ID,
        history,
        payload.requestContextAnchor
      );
      await persistInterruptedSentinelMarks(
        writer,
        WORKSPACE_ID,
        history,
        payload.interruptedSentinelRows
      );
    }
    return { history, payload, view: payloadView(payload) };
  } catch (error) {
    return { threw: errorText(error) };
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** A build as data: the messages and system it would send, and the tools it advertises. */
function payloadView(payload: Awaited<ReturnType<typeof assemblePromptPayload>>): unknown {
  return JSON.parse(
    JSON.stringify({
      messages: payload.messages,
      system: payload.system ?? null,
      tools: Object.keys(payload.tools ?? {}).sort(),
    })
  ) as unknown;
}

const builtView = (built: Built): unknown =>
  "threw" in built ? { threw: built.threw } : built.view;

function scriptOf(turn: TurnPlan): ScriptEntry[] {
  return repliesOf(turn).map((reply) =>
    reply.kind === "error" ? reply : { ...reply, turn: turn.index }
  );
}

/**
 * Settles once the engine has applied every block the turn's last step streams: each text delta,
 * each finished reasoning block's end, and the delta of a thinking block the Stop cuts. Only that
 * step's events count: every earlier step ends with a finish-step, which emits usage-delta before
 * the next step's first block, and an earlier step's text or reasoning would otherwise settle the
 * count before the last step's blocks arrive.
 */
function appliedSignal(streamManager: StreamManager, turn: TurnPlan): Promise<void> {
  const step = turn.steps[turn.steps.length - 1];
  const earlierSteps = turn.steps.length - 1;
  let finishedSteps = 0;
  const owed = { "stream-delta": 0, "reasoning-end": 0, "reasoning-delta": 0 };
  for (const part of step.parts) {
    if (part.type === "text") owed["stream-delta"] += 1;
    if (part.type === "redacted") owed["reasoning-end"] += 1;
    if (part.type === "thinking")
      owed[part.signature == null ? "reasoning-delta" : "reasoning-end"] += 1;
  }
  return new Promise<void>((resolve) => {
    const check = () => {
      if (Object.values(owed).every((count) => count <= 0)) resolve();
    };
    onTurnEngineEvent(streamManager, "usage-delta", () => {
      finishedSteps += 1;
    });
    for (const type of Object.keys(owed) as (keyof typeof owed)[]) {
      onTurnEngineEvent(streamManager, type, () => {
        if (finishedSteps < earlierSteps) return;
        owed[type] -= 1;
        check();
      });
    }
    check();
  });
}

/** The fallback model of a refused turn, per wire. */
const FALLBACK_MODELS: Record<Wire, string> = {
  anthropic: "anthropic:claude-sonnet-5",
  openai: "openai:gpt-6-astra",
  "openai-store-false": "openai:gpt-6-astra",
};

/**
 * The refusal fallback as turnRequestBuilder prepares it: the turn's history with the refused
 * turn's partial reply (the engine's copy of the live parts) in place of its row, assembled again
 * for the fallback model.
 */
function refusalFallback(
  provider: ScriptedProvider,
  inputs: BuildInputs,
  history: MuxMessage[],
  executionScope: ExecutionScope
): ModelFallbackOptions {
  return {
    chain: [FALLBACK_MODELS[inputs.plan.wire]],
    prepare: async (nextModelString, prepareOptions) => {
      const continuation = prepareOptions?.continuation?.assistantMessage;
      const source =
        continuation === undefined ? history : replaceOrAppendMessageById(history, continuation);
      const payload = await assemble(source, inputs, nextModelString);
      return Ok({
        model: provider.fallbackModel,
        modelString: nextModelString,
        messages: payload.messages,
        system: payload.system,
        tools: payload.tools && withExecutionScope(payload.tools, executionScope),
      });
    },
  };
}

/** Runs one turn from its first request; returns the bodies the turn sent and its error. */
async function runTurn(
  session: Session,
  provider: ScriptedProvider,
  inputs: BuildInputs,
  turn: TurnPlan,
  registry: ToolCallDisplayRegistry,
  built: Exclude<Built, { threw: string }>
): Promise<{ bodies: unknown[]; error: string | null }> {
  const { plan } = inputs;
  const { modelString } = MODELS[plan.wire === "anthropic" ? "anthropic" : "openai"];
  const requestHistorySequence = Math.max(
    -1,
    ...built.history.map((row) => row.metadata?.historySequence ?? -1)
  );
  // A row that arrives after the request read history and before the reply's row (a sub-agent
  // report TaskService delivers at once) gets a lower sequence than the reply.
  if (turn.late !== null) await appendRow(session, userRow(session, turn.late));
  const messageId = `assistant-${session.next}`;
  const historySequence = session.next;
  const placeholder = await session.historyService.appendToHistory(WORKSPACE_ID, {
    id: messageId,
    role: "assistant",
    metadata: { historySequence, partial: true, model: modelString },
    parts: [],
  });
  if (!placeholder.success) throw new HistoryWriteError(`append placeholder: ${placeholder.error}`);
  session.next = historySequence + 1;
  const streamManager = createStreamManagerForTests(session.historyService, {
    toolCallDisplayRegistry: registry,
    hostClock: session.clock,
  });
  const before = provider.bodies.length;
  provider.script(scriptOf(turn));
  const streamToken = streamManager.generateStreamToken();
  const executionScope = { workspaceId: WORKSPACE_ID, messageId, token: streamToken };
  const thinkingLevel = plan.thinking ? "high" : "off";
  const providerOptions =
    plan.wire === "anthropic"
      ? plan.thinking
        ? { anthropic: { thinking: { type: "adaptive" } } }
        : {}
      : buildProviderOptions(
          modelString,
          thinkingLevel,
          built.history,
          undefined,
          plan.wire === "openai-store-false" ? { openai: { store: false } } : {},
          WORKSPACE_ID
        );
  const options: TurnExecutionOptions = {
    workspaceId: WORKSPACE_ID,
    messageId,
    model: provider.model,
    modelString,
    messages: built.payload.messages,
    system: built.payload.system,
    tools: built.payload.tools && withExecutionScope(built.payload.tools, executionScope),
    providedStreamToken: streamToken,
    executionScope,
    providerOptions,
    historySequence,
    initialMetadata: { requestHistorySequence },
    thinkingLevel,
    runtime: createRuntime({ type: "local", srcBaseDir: "/tmp" }),
    providedRuntimeTempDir: "",
    ...(turn.ending.kind === "refusal"
      ? { modelFallback: refusalFallback(provider, inputs, built.history, executionScope) }
      : {}),
  } as TurnExecutionOptions;
  // A Stop lands once every block the hanging step streamed has reached the turn's parts, so
  // what the row keeps is a function of the plan: each text delta and each reasoning block's end
  // is an engine event, and the step streams them in order.
  const applied = turn.ending.kind === "stop" ? appliedSignal(streamManager, turn) : null;
  let error: string | null = null;
  // A start that throws fails the turn as one that returns an error does (aiService's catch).
  const started = await streamManager
    .startStream(options)
    .catch((thrown: unknown) => ({ success: false as const, error: errorText(thrown) }));
  if (!started.success) {
    error = `start: ${JSON.stringify(started.error)}`;
  } else {
    if (applied != null) {
      await Promise.race([Promise.all([provider.hung(), applied]), started.data.completion]);
      await streamManager.stopStream(WORKSPACE_ID);
    }
    await started.data.completion;
  }
  return { bodies: provider.bodies.slice(before), error };
}

/**
 * Runs the plan's chat. Checkpoints, per turn t: `build t` (the live build and the reload build
 * of the turn's first request, as data), `sent t` (every request body the turn sent, in order),
 * `turn t` (the turn's start error, or a chat.jsonl write production refused, or null).
 */
export async function driveChat(
  plan: ChatPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  // chat.jsonl and its lock live in memory (no fsync per partial write, no lock files): the turn
  // waits on no disk. A reload is a fresh HistoryService over the same files.
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "request-byte-parity-"));
  const config = new Config(tempDir);
  const files = buildSessionFiles(SessionFilesMemory);
  const locks = buildSessionLocks(
    SessionLocksMemory.pipe(
      Layer.provide(Layer.succeed(HostClockTag)(nodeClock)),
      Layer.provide(createMemoryHost().layer)
    )
  );
  const historyService = new HistoryService(config, files, locks);
  const session: Session = { historyService, tempDir, next: 0, clock: steppingClock() };
  const registry = new ToolCallDisplayRegistry();
  const tools = toolsFor(plan, registry);
  const provider = createScriptedProvider(plan.wire);
  try {
    // An exchange edited by hand: readable rows, without the metadata every row Xum writes has.
    if (plan.handEdited === "no metadata") {
      const dir = path.join(config.sessionsDir, WORKSPACE_ID);
      await files.ensurePrivateDir(dir);
      const rows = [
        { id: "hand-edited-ask", role: "user", parts: [{ type: "text", text: "Edited." }] },
        { id: "hand-edited-reply", role: "assistant", parts: [{ type: "text", text: "Edited." }] },
      ];
      const lines = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
      await files.promises.appendFile(path.join(dir, "chat.jsonl"), lines);
    }
    if (plan.handEdited === "unreadable MCP results")
      await appendUnreadableMcpExchange(session, plan.wire);
    if (plan.legacy !== null) await appendLegacyExchange(session, plan.legacy);
    for (const turn of plan.turns) {
      try {
        if (turn.workflow) await appendWorkflowCommand(session);
        if (turn.start === "message") await appendUser(session, turn);
        // aiService commits the partial row before it builds the request.
        await historyService.commitPartial(WORKSPACE_ID);
        const writes: RowWrite[] = [];
        const inputs: BuildInputs = { plan, tools, context: turn.context };
        const live = await build(historyService, inputs, writes);
        observe(`writes ${turn.index}`, writes);
        // A reload: a fresh HistoryService over the same files, built the same way.
        const reloaded = await build(new HistoryService(config, files, locks), inputs, null);
        observe(`build ${turn.index}`, { live: builtView(live), reload: builtView(reloaded) });
        if ("threw" in live) return;
        const { bodies, error } = await runTurn(session, provider, inputs, turn, registry, live);
        observe(`sent ${turn.index}`, bodies);
        observe(`turn ${turn.index}`, error);
      } catch (error) {
        if (!(error instanceof HistoryWriteError)) throw error;
        observe(`turn ${turn.index}`, error.message);
        return;
      }
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
