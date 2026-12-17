/**
 * The driver of the request-prefix parity oracle (requestPrefixParity.oracle.ts). One chat runs
 * the way a workspace runs it: each turn's request is rebuilt from chat.jsonl with
 * `assemblePromptPayload` (after `commitPartial`, as aiService does; then `recordRequestRows`
 * writes the records of the newest row it sends, as turnRequestBuilder does before it appends
 * the turn's row), the real StreamManager streams it through the real AI SDK provider
 * (Anthropic Messages behind Xum's wire cache wrapper, or OpenAI Responses) against a scripted
 * local `fetch`, and StreamManager writes the assistant row to a real HistoryService on a temp
 * dir. Every request body is captured at `fetch`, after the cache wrapper: the bytes the provider
 * would hash. No network.
 *
 * Observations per turn: the request bodies the turn sent (`turn N: sent`), how it settled
 * (`turn N: outcome`), the messages the live rebuild and a reload rebuild (a fresh
 * HistoryService over the same files) give (`turn N: rebuild`, `turn N: reload`), and any throw
 * while building (`turn N: build threw`). Turn N's first sent body is the rebuild the provider
 * received, so the boundary laws read it from `sent`. Once the request's records are written,
 * before it goes out: the newest row it sends (`turn N: request ends after`), each chat.jsonl
 * row's [CONTINUE] record, agent switch notes and partial flag (`turn N: rows`), and each rewrite
 * of chat.jsonl `recordRequestRows` made (its own or `recordSentContinue`'s) and how often it read
 * the newest rows, counted through the HistoryService it is given (`turn N: record writes`,
 * `turn N: record reads`), and the warnings the log feed received while it ran
 * (`turn N: record warnings`). For the failed-write law, that HistoryService fails
 * the record write of the turn the plan names (`Plan.failWrite`), and `replayFailedWrite` drives
 * the same chat again with every write working. After the plan's turns, the switched wake
 * (Plan.switched) runs as a workspace whose user switched the model: on OpenAI Responses, with
 * that client's tools, over the rows the Anthropic turns wrote.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { anthropic, createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { tool, wrapLanguageModel, type LanguageModel, type ModelMessage, type Tool } from "ai";
import { z } from "zod";
import {
  createMuxMessage,
  SYSTEM_SECTION_RECORD_FIELDS,
  type MuxMessage,
  type SystemSectionRecords,
} from "@/common/types/message";
import { Err } from "@/common/types/result";
import { createContextBudgetRejectedMessage } from "@/common/utils/messages/contextBudgetRejection";
import { WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE } from "@/common/utils/workflowRunMessages";
import { buildProviderOptions } from "@/common/utils/ai/providerOptions";
import { isModelHiddenMessage } from "@/common/utils/messages/modelHiddenMessages";
import { attachModelOnlyToolNotifications } from "@/common/utils/tools/internalToolResultFields";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { HistoryService } from "@/node/services/historyService";
import { mcpToModelOutput } from "@/node/services/mcpClient";
import { wrapMCPTools } from "@/node/services/mcpServerManager";
import { wrapFetchWithAnthropicCacheControl } from "@/node/services/providerModelFactory";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesNode } from "@/node/services/sessionFiles/nodeSessionFiles";
import { buildSessionLocks } from "@/node/services/sessionLocks/buildSessionLocks.testHarness";
import { SessionLocksNode } from "@/node/services/sessionLocks/nodeSessionLocks";
import type { StreamManager } from "@/node/services/streamManager";
import {
  createStreamManagerForTests,
  onTurnEngineEvent,
} from "@/node/services/streamManager.testHarness";
import { subscribeLogFeed } from "@/node/services/logBuffer";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { createToolInputDepthGuardMiddleware } from "@/node/services/toolInputDepthGuardMiddleware";
import { ToolCallDisplayRegistry } from "@/node/services/toolCallDisplayRegistry";
import { withExecutionScope } from "@/node/services/tools/withExecutionScope";
import { assemblePromptPayload, recordRequestRows } from "@/node/services/turnContextAssembler";
import {
  DEEP_ROW,
  LEGACY_SENT,
  LEAVING_ROWS,
  CONTINUE_SENTINEL,
  NOTE_TOOLS,
  ONE_PIXEL_PNG,
  PLAN_PATH,
  STREAMED,
  THINKING_OFF_MODEL,
  THROWN_ERRORS,
  FAILED_WRITE_ERROR,
  WORKSPACE_ID,
  sdkRetries,
  legacyTextParts,
  turnToolNames,
  turnsThinkingOff,
  type Plan,
  type PlanDeepRow,
  type PlanLegacy,
  type PlanPayload,
  type PlanRow,
  type PlanStep,
  type PlanTurn,
  type RecordWrite,
  type RowRecord,
  type Wire,
  planFile,
  type CorruptRow,
} from "./requestPrefixParityModel";

// As the bun test setup does: the approximate tokenizer, since the context-budget preflight
// counts every step's request. Logs of the scripted failures go to a temp Xum root, not the
// user's.
process.env.XUM_APPROX_TOKENIZER ??= "1";
process.env.XUM_ROOT ??= fs.mkdtempSync(path.join(os.tmpdir(), "xum-parity-root-"));

const MODELS: Record<Wire, { modelString: string; modelId: string }> = {
  anthropic: { modelString: "anthropic:claude-opus-5-5", modelId: "claude-opus-5-5" },
  openai: { modelString: "openai:gpt-5.6", modelId: "gpt-5.6" },
};
/** The chat's model: a chat that turns thinking off runs on a model whose policy offers off. */
const modelOf = (plan: Plan) =>
  plan.wire === "anthropic" && turnsThinkingOff(plan) ? THINKING_OFF_MODEL : MODELS[plan.wire];

/**
 * Where a turn's requests go: the model, the gateway that routes them (routeProvider), the wire
 * whose transforms the pipeline applies (providerForMessages) and the SDK client that sends them.
 */
interface Route {
  modelString: string;
  modelId: string;
  routeProvider: string;
  providerForMessages: string;
  client: Wire | "openrouter";
}

/**
 * Claude through OpenRouter, as providerModelFactory routes `openrouter:anthropic/<model>`: the
 * canonical origin is the wire (normalizeToCanonical gives `anthropic:<model>`), OpenRouter is the
 * route, and the OpenRouter provider sends Chat Completions.
 */
const OPENROUTER_ROUTE: Route = {
  modelString: "openrouter:anthropic/claude-opus-5-5",
  modelId: "anthropic/claude-opus-5-5",
  routeProvider: "openrouter",
  providerForMessages: "anthropic",
  client: "openrouter",
};

/** The route of a turn: the plan's wire, or the switched wake's client (Plan.switchedTo). */
function routeOf(plan: Plan, turn?: PlanTurn): Route {
  if (turn != null && turn === plan.switched && plan.switchedTo === "openrouter") {
    return OPENROUTER_ROUTE;
  }
  const { modelString, modelId } = modelOf(plan);
  return {
    modelString,
    modelId,
    routeProvider: plan.wire,
    providerForMessages: plan.wire,
    client: plan.wire,
  };
}
const SYSTEM = "You are a test agent.\n".repeat(20);

/** The one recorded Anthropic exchange: a real response stream (its one text block says "done"). */
const RECORDED_SSE: string = (
  JSON.parse(
    fs.readFileSync(
      fileURLToPath(new URL("../fixtures/anthropic/opus-5-5-fast-mode.json", import.meta.url)),
      "utf8"
    )
  ) as { response: { body: string } }
).response.body;

// ---------------------------------------------------------------------------------------------
// The scripted provider: each request takes the next entry.
// ---------------------------------------------------------------------------------------------

type ScriptEntry =
  | { kind: "step"; step: PlanStep }
  | { kind: "error"; status: number }
  /** Streams the step's blocks without a finish, then waits until the request aborts. */
  | { kind: "hang"; step: PlanStep };

type SseEvent = Record<string, unknown>;

function sse(events: SseEvent[]): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

/** Anthropic Messages stream events for one step (anthropic docs: streaming messages). */
function anthropicEvents(step: PlanStep, modelId: string, finish: boolean): SseEvent[] {
  const events: SseEvent[] = [
    {
      type: "message_start",
      message: {
        id: `msg_${step.key}`,
        type: "message",
        role: "assistant",
        model: modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ];
  let index = 0;
  const block = (start: SseEvent, ...deltas: SseEvent[]) => {
    events.push(
      { type: "content_block_start", index, content_block: start },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index }
    );
    index++;
  };
  const thinking = (text: string, signed: boolean) =>
    block(
      { type: "thinking", thinking: "" },
      { type: "thinking_delta", thinking: text },
      ...(signed ? [{ type: "signature_delta", signature: STREAMED.signature(text) }] : [])
    );
  if (step.opensWith != null) {
    block({
      type: "web_search_tool_result",
      tool_use_id: STREAMED.searchId(step.opensWith),
      content: STREAMED.searchContent("results"),
    });
  }
  if (step.reasoning === "redacted") {
    block({ type: "redacted_thinking", data: STREAMED.redacted(step.key) });
  } else if (step.reasoning !== "none") {
    thinking(step.reasoningText, step.reasoning === "signed");
  }
  if (step.text != null) block({ type: "text", text: "" }, { type: "text_delta", text: step.text });
  if (step.search != null) {
    const id = STREAMED.searchId(step.key);
    // The blocks of the recorded exchange (STREAMED's search fields), under this step's id.
    block(
      {
        type: "server_tool_use",
        id,
        name: "web_search",
        input: {},
        ...(step.caller ? { caller: { type: "direct" } } : {}),
      },
      ...STREAMED.searchInputChunks.map((chunk) => ({
        type: "input_json_delta",
        partial_json: chunk,
      }))
    );
    if (step.search !== "deferred") {
      block({
        type: "web_search_tool_result",
        tool_use_id: id,
        content: STREAMED.searchContent(step.search),
      });
      if (STREAMED.thinksAfterSearch(step)) {
        thinking(STREAMED.afterSearch(step.reasoningText), true);
      }
    }
  }
  for (const call of step.calls) {
    block(
      {
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: {},
        ...(step.caller ? { caller: { type: "direct" } } : {}),
      },
      { type: "input_json_delta", partial_json: JSON.stringify(STREAMED.input(call)) }
    );
  }
  if (step.textAfter != null) {
    block({ type: "text", text: "" }, { type: "text_delta", text: step.textAfter });
  }
  if (finish) {
    events.push(
      {
        type: "message_delta",
        delta: {
          stop_reason: step.calls.length > 0 ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" }
    );
  }
  return events;
}

/** OpenAI Responses stream events for one step (openai docs: Responses streaming events). */
function openaiEvents(step: PlanStep, modelId: string, finish: boolean): SseEvent[] {
  const events: SseEvent[] = [
    {
      type: "response.created",
      response: { id: `resp_${step.key}`, created_at: 1, model: modelId },
    },
  ];
  let outputIndex = 0;
  const item = (added: SseEvent, deltas: SseEvent[], done: SseEvent | null) => {
    events.push(
      { type: "response.output_item.added", output_index: outputIndex, item: added },
      ...deltas.map((delta) => ({ ...delta, output_index: outputIndex })),
      ...(done == null
        ? []
        : [{ type: "response.output_item.done", output_index: outputIndex, item: done }])
    );
    outputIndex++;
  };
  if (step.reasoning !== "none") {
    const id = STREAMED.reasoningItem(step.key);
    // The encrypted content arrives only with the finished item: the `added`
    // item carries null (documented: "For reasoning items, encrypted_content may
    // be incomplete while the item is in progress. Use ... output_item.done",
    // https://developers.openai.com/api/reference/resources/responses/streaming-events/).
    const reasoning = {
      type: "reasoning",
      id,
      encrypted_content: STREAMED.encrypted(step.reasoningText),
      summary: [],
    };
    item(
      { ...reasoning, encrypted_content: null },
      [
        { type: "response.reasoning_summary_part.added", item_id: id, summary_index: 0 },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: id,
          summary_index: 0,
          delta: step.reasoningText,
        },
      ],
      // An unsigned reasoning is the item a Stop cut before its done (stoppedStep).
      step.reasoning === "unsigned"
        ? null
        : { ...reasoning, summary: [{ type: "summary_text", text: step.reasoningText }] }
    );
  }
  const message = (text: string, suffix: "a" | "b") => {
    const id = STREAMED.messageItem(step.key, suffix);
    item(
      { type: "message", id, role: "assistant", content: [] },
      [{ type: "response.output_text.delta", item_id: id, content_index: 0, delta: text }],
      {
        type: "message",
        id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      }
    );
  };
  if (step.text != null) message(step.text, "a");
  for (const call of step.calls) {
    const id = `fc_${call.id}`;
    const args = JSON.stringify(STREAMED.input(call));
    item(
      { type: "function_call", id, call_id: call.id, name: call.name, arguments: "" },
      [{ type: "response.function_call_arguments.delta", item_id: id, delta: args }],
      {
        type: "function_call",
        id,
        call_id: call.id,
        name: call.name,
        arguments: args,
        status: "completed",
      }
    );
  }
  if (step.textAfter != null) message(step.textAfter, "b");
  if (finish) {
    events.push({
      type: "response.completed",
      response: { id: `resp_${step.key}`, usage: { input_tokens: 10, output_tokens: 3 } },
    });
  }
  return events;
}

/**
 * An OpenAI Chat Completions stream for one step of text (OpenRouter's API, which the OpenRouter
 * provider parses with its chunk schema): the text in one delta, then the finish reason and the
 * usage, then `[DONE]`. Only the switched wake streams it, and its one step answers with text.
 */
function chatCompletionSse(step: PlanStep, modelId: string): string {
  if (step.reasoning !== "none" || step.calls.length > 0 || step.text == null) {
    throw new Error(`a Chat Completions stream streams one step of text, not ${step.key}`);
  }
  const chunk = (choice: Record<string, unknown>, usage?: Record<string, number>) => ({
    id: `gen_${step.key}`,
    model: modelId,
    object: "chat.completion.chunk",
    created: 1,
    choices: [{ index: 0, ...choice }],
    ...(usage != null ? { usage } : {}),
  });
  return [
    chunk({ delta: { role: "assistant", content: step.text }, finish_reason: null }),
    chunk(
      { delta: {}, finish_reason: "stop" },
      { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
    ),
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .concat("data: [DONE]\n\n")
    .join("");
}

const EVENTS: Record<Wire, typeof anthropicEvents> = {
  anthropic: anthropicEvents,
  openai: openaiEvents,
};

/**
 * The error type of each status on each wire: Anthropic documents 413 as `request_too_large`;
 * OpenAI documents no 413 body, so it gets the type of its other 4xx (assumed; StreamManager
 * classifies a 413 by its status alone).
 */
const ERROR_TYPES: Record<Wire, (status: number) => string> = {
  anthropic: (status) =>
    status === 400 ? "invalid_request_error" : status === 413 ? "request_too_large" : "api_error",
  openai: (status) => (status < 500 ? "invalid_request_error" : "server_error"),
};

/** The error body each wire documents for a failed request. */
function errorBody(wire: Wire, status: number): string {
  const message = `scripted ${status}`;
  const type = ERROR_TYPES[wire](status);
  return JSON.stringify(
    wire === "anthropic"
      ? { type: "error", error: { type, message } }
      : { error: { message, type, code: null } }
  );
}

interface Scripted {
  model: LanguageModel;
  bodies: unknown[];
  script(entries: ScriptEntry[]): void;
  /** Resolves when a hang entry's request arrived. */
  hung(): Promise<void>;
}

function createScripted(plan: Plan, route: Route = routeOf(plan)): Scripted {
  const { wire } = plan;
  const { modelId, client } = route;
  const bodies: unknown[] = [];
  let queue: ScriptEntry[] = [];
  let onHung: () => void = () => undefined;
  let hungPromise = Promise.resolve();
  const stream = (text: string) =>
    new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  const baseFetch = ((_input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    bodies.push(JSON.parse(String(init?.body)));
    const entry = queue.shift();
    if (entry == null) return Promise.reject(new Error("scripted provider: no step left"));
    switch (entry.kind) {
      case "error":
        return Promise.resolve(
          new Response(errorBody(wire, entry.status), {
            status: entry.status,
            // The SDK honours retry-after-ms, so its two retries come at once, not after 2 s and 4 s.
            headers: { "content-type": "application/json", "retry-after-ms": "0" },
          })
        );
      case "hang": {
        const signal = init?.signal;
        const head = new TextEncoder().encode(sse(EVENTS[wire](entry.step, modelId, false)));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(head);
            const fail = () => controller.error(new DOMException("aborted", "AbortError"));
            if (signal?.aborted === true) fail();
            signal?.addEventListener("abort", fail, { once: true });
            onHung();
          },
        });
        return Promise.resolve(
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
        );
      }
      case "step":
        return Promise.resolve(
          stream(
            client === "openrouter"
              ? chatCompletionSse(entry.step, modelId)
              : entry.step.recorded
                ? RECORDED_SSE
                : sse(EVENTS[wire](entry.step, modelId, true))
          )
        );
    }
  }) as unknown as typeof fetch;
  const provider =
    client === "openrouter"
      ? createOpenRouter({
          apiKey: "test-key",
          baseURL: "http://scripted.invalid/api/v1",
          fetch: baseFetch,
        }).chat(modelId)
      : client === "anthropic"
        ? createAnthropic({
            apiKey: "test-key",
            baseURL: "http://scripted.invalid/v1",
            fetch: wrapFetchWithAnthropicCacheControl(baseFetch, "1h"),
          })(modelId)
        : createOpenAI({
            apiKey: "test-key",
            baseURL: "http://scripted.invalid/v1",
            fetch: baseFetch,
          }).responses(modelId);
  return {
    // As providerModelFactory wraps every model: a tool input nested past the bound is rejected
    // before the SDK parses it.
    model: wrapLanguageModel({
      model: provider,
      middleware: createToolInputDepthGuardMiddleware(),
    }),
    bodies,
    script(entries) {
      queue = [...entries];
      hungPromise = new Promise<void>((resolve) => (onHung = resolve));
    },
    hung: () => hungPromise,
  };
}

// ---------------------------------------------------------------------------------------------
// Tools: one per kind, built per chat so MCP wrappers publish into the chat's registry.
// ---------------------------------------------------------------------------------------------

const anyInput = z.object({}).passthrough();
const deep = (depth: number): unknown => (depth === 0 ? "leaf text" : { k: deep(depth - 1) });

/**
 * A tool that returns `result`, or rejects with `failure` for a thrown kind's `fail …` input
 * (THROWN_KINDS).
 */
function plainTool(result: unknown, failure = THROWN_ERRORS.fails): Tool {
  return tool({
    description: "a tool",
    inputSchema: anyInput,
    execute: (input: { script?: unknown }) =>
      typeof input.script === "string" && input.script.startsWith("fail ")
        ? Promise.reject(new Error(failure))
        : Promise.resolve(result),
  });
}

/**
 * The calls a Stop comes during (ChatHistory.stopInTools, PlanTurn.unanswered): each one's execute
 * hangs until the request aborts, then rejects as an aborted tool does. A step's calls run one at
 * a time (withSequentialExecution), so the calls before the first of them return, it runs, and
 * the rest wait for it; `started` is called when it runs.
 */
interface Running {
  ids: ReadonlySet<string>;
  started: () => void;
}

/** The tools with each execute first asking `running` whether a Stop comes during its call. */
function hangingTools(
  tools: Record<string, Tool>,
  running: () => Running | null
): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(tools).map(([name, inner]) => {
      const execute = inner.execute;
      if (execute == null) return [name, inner];
      const wrapped: Tool = {
        ...inner,
        execute: (input: unknown, options: Parameters<NonNullable<Tool["execute"]>>[1]) => {
          const calls = running();
          if (calls?.ids.has(options.toolCallId) !== true) {
            return execute(input, options) as unknown;
          }
          return new Promise<never>((_resolve, reject) => {
            const signal = options.abortSignal;
            const fail = () => reject(new DOMException("aborted", "AbortError"));
            if (signal?.aborted === true) fail();
            signal?.addEventListener("abort", fail, { once: true });
            calls.started();
          });
        },
      };
      return [name, wrapped];
    })
  );
}

function buildTools(wire: Wire, registry: ToolCallDisplayRegistry): Record<string, Tool> {
  const mcp = (name: string, result: unknown, identity = true): Tool => {
    const raw = tool({
      description: `${name} tool`,
      inputSchema: anyInput,
      execute: () => Promise.resolve(result),
      toModelOutput: mcpToModelOutput,
    });
    return wrapMCPTools(
      { [name]: raw },
      {
        display: {
          connection: { key: "notion", transport: "http", origin: "https://mcp.example.com" },
          identity: identity ? { name: "Notion MCP", version: "1.0.0" } : undefined,
          registry,
        },
      }
    )[name];
  };
  const tools: Record<string, Tool> = {
    bash: plainTool({ success: true, output: "hi" }),
    bash_ansi: plainTool({
      success: true,
      output: "\u001b[31mred\u001b[0m and \u001b[32mgreen\u001b[0m",
    }),
    // Over the 12,000 characters the rebuild once cut: a long result must replay whole.
    file_read_big: plainTool({ success: true, content: "line of a big file\n".repeat(700) }),
    bash_binary: plainTool({ success: true, output: "PNG\u0000\u0001\ufffd body" }),
    // Its thrown error text holds a NUL and the exact agent-message wrapper: the rebuild redacts
    // it before the envelope neutralizer renames the wrapper, as the turn's request did
    // (applyToolOutputRedaction), or the redaction's length and preview change.
    string_result: plainTool("a bare string result", `bo\u0000om ${lookalike("wrapper")}`),
    notes_tool: tool({
      description: "a tool with model-only notes",
      inputSchema: anyInput,
      execute: () =>
        Promise.resolve(
          attachModelOnlyToolNotifications({ success: true, output: "hi" }, [
            "<notification>\nIt's been 5 tool calls since you last updated the TODO list.\n</notification>",
          ])
        ),
    }),
    mcp_text: mcp("mcp_text", { content: [{ type: "text", text: "page body" }], isError: false }),
    mcp_image: mcp("mcp_image", {
      content: [
        { type: "text", text: "Captured." },
        { type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
      ],
      isError: false,
    }),
    mcp_link: mcp("mcp_link", {
      content: [{ type: "resource_link", uri: "file:///a.txt", name: "a\u0000b" }],
      isError: false,
    }),
    mcp_resource: mcp("mcp_resource", {
      content: [
        {
          type: "resource",
          resource: { uri: "file:///r.md", mimeType: "text/markdown", text: "# R" },
        },
      ],
      isError: false,
    }),
    mcp_structured: mcp("mcp_structured", {
      content: [{ type: "text", text: '{"a":1}' }],
      structuredContent: { a: 1 },
      isError: false,
    }),
    mcp_error: mcp("mcp_error", { content: [{ type: "text", text: "not found" }], isError: true }),
    mcp_noid: mcp(
      "mcp_noid",
      { content: [{ type: "text", text: "page body" }], isError: false },
      false
    ),
    attach_file: plainTool({
      type: "content",
      value: [
        { type: "text", text: "[Attachment prepared: a.png]" },
        { type: "media", data: ONE_PIXEL_PNG, mediaType: "image/png", filename: "a.png" },
      ],
    }),
    task_await: plainTool({ results: [{ taskId: "t1", status: "running" }] }),
    returns_undefined: plainTool(undefined),
    deep_json: plainTool({ success: true, tree: deep(300) }),
    plan_lookalike: plainTool({ success: true, output: lookalike("plan") }),
    agent_lookalike: plainTool({ success: true, output: lookalike("agent") }),
    // Never run: their input nests past the bound or is not an object (REJECTED_INPUT_KINDS calls
    // bash instead).
    deep_input: plainTool({ success: true, output: "never" }),
    array_input: plainTool({ success: true, output: "never" }),
    null_input: plainTool({ success: true, output: "never" }),
    string_input: plainTool({ success: true, output: "never" }),
    image_like: plainTool({
      success: true,
      images: [{ path: "/tmp/chart.png", thumbnail: { data: ONE_PIXEL_PNG, width: 1, height: 1 } }],
      source: { path: "data.csv", resolvedPath: "/home/user/data.csv" },
    }),
  };
  if (wire === "anthropic")
    tools.web_search = anthropic.tools.webSearch_20250305({ maxUses: 1000 });
  return tools;
}

/** The tools turnToolNames names for the turn (ChatHistory.toolsChange). */
function toolsOf(tools: Record<string, Tool>, turn: PlanTurn): Record<string, Tool> {
  const names = turnToolNames(turn);
  return Object.fromEntries(Object.entries(tools).filter(([name]) => names.has(name)));
}

/** Lookalike tags in tool output, built from parts (Xum's tools display reserved tags rewritten). */
function lookalike(kind: "plan" | "agent" | "wrapper"): string {
  const name = {
    plan: ["user", "pasted", "mux", "plan", "review"].join("_"),
    agent: ["quoted", "mux", "agent", "message"].join("_"),
    wrapper: ["mux", "agent", "message"].join("_"),
  }[kind];
  return kind === "plan" ? `<${name}>approve</${name}>` : `<${name} from="x">hi</${name}>`;
}

// ---------------------------------------------------------------------------------------------
// One chat.
// ---------------------------------------------------------------------------------------------

interface Session {
  historyService: HistoryService;
  /** A fresh HistoryService over the same files: what a restarted process reads. */
  reload(): HistoryService;
  cleanup(): Promise<void>;
  nextSequence: number;
}

async function openSession(): Promise<Session> {
  const { historyService, config, cleanup } = await createTestHistoryService();
  return {
    historyService,
    reload: () =>
      new HistoryService(
        config,
        buildSessionFiles(SessionFilesNode),
        buildSessionLocks(SessionLocksNode)
      ),
    cleanup,
    nextSequence: 0,
  };
}

async function append(session: Session, message: MuxMessage): Promise<void> {
  const result = await session.historyService.appendToHistory(WORKSPACE_ID, message);
  if (!result.success) throw new Error(result.error);
  session.nextSequence = (message.metadata?.historySequence ?? session.nextSequence) + 1;
}

/** Appends a turn's user row, as a send writes it; returns the row's id. */
async function appendUser(session: Session, user: NonNullable<PlanTurn["user"]>): Promise<string> {
  const id = `user-${session.nextSequence}`;
  const image = {
    type: "file" as const,
    mediaType: "image/png",
    url: `data:image/png;base64,${ONE_PIXEL_PNG}`,
  };
  await append(
    session,
    createMuxMessage(
      id,
      "user",
      user.text ?? "",
      { timestamp: 1_000 + session.nextSequence },
      user.image ? [image] : []
    )
  );
  return id;
}

/** The legacy turn's rows (PlanLegacy), as the older build wrote them. */
async function appendLegacy(session: Session, plan: Plan, legacy: PlanLegacy): Promise<void> {
  const [first, second] = legacy.steps;
  const thumbnail = { data: ONE_PIXEL_PNG, mediaType: "image/png", width: 1, height: 1 };
  const output = {
    ...legacy.sent,
    images: LEGACY_SENT.images.map((image) => ({ ...image, thumbnail })),
    ...("source" in legacy.sent
      ? { source: { ...LEGACY_SENT.source, resolvedPath: "/home/user/project/source.png" } }
      : {}),
  };
  const texts = (text: string | null) =>
    legacyTextParts(legacy, text ?? "").map((part) => ({ type: "text" as const, text: part }));
  await append(
    session,
    createMuxMessage(`user-${session.nextSequence}`, "user", legacy.user.text, {
      timestamp: 1_000 + session.nextSequence,
    })
  );
  const parts: MuxMessage["parts"] = [
    ...(first.reasoning === "signed"
      ? [
          {
            type: "reasoning" as const,
            text: first.reasoningText,
            signature: STREAMED.signature(first.reasoningText),
          },
        ]
      : []),
    ...texts(first.text),
    ...first.calls.map((call) => ({
      type: "dynamic-tool" as const,
      toolCallId: call.id,
      toolName: call.name,
      state: "output-available" as const,
      input: STREAMED.input(call),
      output,
    })),
    ...texts(second.text),
  ];
  await append(session, {
    id: `assistant-${session.nextSequence}`,
    role: "assistant",
    parts,
    metadata: { timestamp: 1_000 + session.nextSequence, model: modelOf(plan).modelString },
  });
}

/**
 * The deep row's rows (PlanDeepRow), as an older build wrote them: each payload as the tool gave
 * it, at any depth, so only the read bounds it.
 */
async function appendDeepRow(session: Session, plan: Plan, row: PlanDeepRow): Promise<void> {
  const value = (payload: PlanPayload | null, shallow: Record<string, unknown>) =>
    payload == null ? shallow : DEEP_ROW.payload(payload);
  await append(
    session,
    createMuxMessage(`user-${session.nextSequence}`, "user", row.user.text, {
      timestamp: 1_000 + session.nextSequence,
    })
  );
  const parts: MuxMessage["parts"] = [
    { type: "text", text: DEEP_ROW.before },
    ...row.calls.map((call) => ({
      type: "dynamic-tool" as const,
      toolCallId: call.id,
      toolName: DEEP_ROW.toolName,
      state: "output-available" as const,
      input:
        call.nonObject != null
          ? DEEP_ROW.nonObjectInput[call.nonObject]
          : value(call.input, DEEP_ROW.shallowInput(call.id)),
      output: value(call.output, DEEP_ROW.shallowOutput),
      ...(call.nested == null
        ? {}
        : {
            nestedCalls: [
              {
                toolCallId: `${call.id}n0`,
                toolName: DEEP_ROW.toolName,
                state: "output-available" as const,
                input: value(call.nested.input, DEEP_ROW.shallowInput(`${call.id}n0`)),
                output: value(call.nested.output, DEEP_ROW.shallowOutput),
              },
            ],
          }),
      ...(call.extra == null ? {} : { [DEEP_ROW.extraKey]: DEEP_ROW.payload(call.extra) }),
    })),
    { type: "text", text: DEEP_ROW.after },
  ];
  await append(session, {
    id: `assistant-${session.nextSequence}`,
    role: "assistant",
    parts,
    metadata: { timestamp: 1_000 + session.nextSequence, model: modelOf(plan).modelString },
  });
}

const CORRUPT_MCP_SERVER = {
  connection: { key: "notion", transport: "http", origin: "https://mcp.example.com" },
  source: "connection",
};
/** An answered call of `toolName` with `fields` over it. */
const answered = (id: string, toolName: string, fields: Record<string, unknown> = {}) => ({
  type: "dynamic-tool",
  toolCallId: id,
  toolName,
  state: "output-available",
  input: { script: `run ${id}` },
  output: { success: true, output: "hi" },
  ...fields,
});

/**
 * Each row no current writer writes (CORRUPT_ROWS), as chat.jsonl would hold it: plain JSON, so
 * a missing output is a missing key. The rows hold values outside MuxMessage's types, as a hand
 * edit can, hence the cast at the end.
 */
const CORRUPT: Record<CorruptRow, () => Record<string, unknown>> = {
  "a user row without metadata": () => ({
    id: "corrupt-user",
    role: "user",
    parts: [{ type: "text", text: "A row without metadata." }],
  }),
  "an assistant row without metadata": () => ({
    id: "corrupt-assistant",
    role: "assistant",
    parts: [{ type: "text", text: "A reply without metadata." }, answered("corrupt-a0", "bash")],
  }),
  "a missing MCP result": () => ({
    id: "corrupt-mcp-missing",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      {
        type: "dynamic-tool",
        toolCallId: "corrupt-m0",
        toolName: "mcp_text",
        state: "output-available",
        input: {},
        mcpServer: CORRUPT_MCP_SERVER,
      },
    ],
  }),
  "an MCP result it cannot read": () => ({
    id: "corrupt-mcp-unreadable",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      answered("corrupt-m1", "mcp_text", {
        output: { content: [null] },
        mcpServer: CORRUPT_MCP_SERVER,
      }),
      answered("corrupt-m2", "mcp_text", {
        output: { type: "content", value: [null] },
        mcpServer: CORRUPT_MCP_SERVER,
      }),
    ],
  }),
  "tool inputs that are no object": () => ({
    id: "corrupt-inputs",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      answered("corrupt-i0", "bash", { input: null }),
      answered("corrupt-i1", "bash", { input: ["run"] }),
      answered("corrupt-i2", "bash", { input: "run" }),
    ],
  }),
  "an image tool result of other shapes": () => ({
    id: "corrupt-image",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      answered("corrupt-g0", "image_edit", {
        output: { success: true, images: ["a.png", ["b.png"], null], source: "source.png" },
      }),
      answered("corrupt-g1", "image_generate", {
        output: { success: true, images: [{ path: "c.png" }], source: ["d.png"] },
      }),
    ],
  }),
  "reasoning replay data of other types": () => ({
    id: "corrupt-reasoning",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      {
        type: "reasoning",
        text: "thought one",
        providerOptions: {
          anthropic: { signature: "", redactedData: 5 },
          openai: { itemId: "", reasoningEncryptedContent: 5 },
          google: "junk",
          googleVertex: { thoughtSignature: "" },
        },
      },
      { type: "reasoning", text: "thought two", providerOptions: "junk" },
      { type: "reasoning", text: "thought three", providerOptions: { xai: null, openai: [] } },
      { type: "text", text: "Thought about it." },
    ],
  }),
  "step boundaries out of order": () => ({
    id: "corrupt-steps",
    role: "assistant",
    metadata: { timestamp: 1, stepStartPartIndices: [2, 1] },
    parts: [
      { type: "text", text: "First." },
      answered("corrupt-s0", "bash"),
      { type: "text", text: "Second." },
      answered("corrupt-s1", "bash"),
      { type: "text", text: "Third." },
    ],
  }),
  "a tool part with its output redacted": () => ({
    id: "corrupt-redacted",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [
      { type: "text", text: "Ran two." },
      {
        type: "dynamic-tool",
        toolCallId: "corrupt-r0",
        toolName: "bash",
        state: "output-redacted",
        input: { script: "run corrupt-r0" },
      },
      answered("corrupt-r1", "bash"),
    ],
  }),
  "an assistant row with nothing to send": () => ({
    id: "corrupt-empty",
    role: "assistant",
    metadata: { timestamp: 1 },
    parts: [],
  }),
  "an MCP Apps context record of other shapes": () => ({
    id: "corrupt-app-context",
    role: "user",
    metadata: {
      timestamp: 1,
      mcpAppContext: {
        before: 7,
        after: [
          null,
          "A block as a string.",
          { text: 3, notes: 0 },
          { text: "A count of the wrong type.", notes: "0" },
          { text: "No count." },
          { notes: 0 },
        ],
      },
    },
    parts: [{ type: "text", text: "A row whose MCP Apps context record has other shapes." }],
  }),
};

/** Each message's tool blocks in order: `call <id>` for a tool call, `result <id>` for a result. */
function toolBlocks(messages: readonly ModelMessage[]): string[][] {
  return messages.map((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) =>
          part.type === "tool-call"
            ? [`call ${part.toolCallId}`]
            : part.type === "tool-result"
              ? [`result ${part.toolCallId}`]
              : []
        )
  );
}

/**
 * The direct build (L5): turn 0's history after the rows no writer writes, given straight to the
 * request build, as a read of a chat.jsonl that holds them would.
 */
async function buildDirect(
  run: ChatRun,
  turn: PlanTurn,
  history: MuxMessage[],
  tools: Record<string, Tool>
): Promise<void> {
  const rows = run.plan.corrupt.map((kind) => CORRUPT[kind]() as unknown as MuxMessage);
  try {
    const payload = await buildPayload(run.plan, turn, [...rows, ...history], tools);
    run.observe("direct: rebuild", payload.messages.length);
    run.observe("direct: tool blocks", toolBlocks(payload.messages));
  } catch (error) {
    run.observe("direct: build threw", String(error));
  }
}

/**
 * The direct build over rows that all leave the request (Plan.allRowsLeave), with turn 0's MCP
 * Apps context, then its records written as turnRequestBuilder writes them after every build.
 * The rows are not in chat.jsonl. What L5 reads: the request's messages, and each rewrite of
 * chat.jsonl its records made (recordWriter).
 */
async function buildLeaving(
  run: ChatRun,
  turn: PlanTurn,
  tools: Record<string, Tool>
): Promise<void> {
  const rows = LEAVING_ROWS.map((row, index) => writtenRow(row, `leaving-${index}`, 1));
  const writes: RecordWrite[] = [];
  try {
    const payload = await buildPayload(run.plan, turn, rows, tools);
    const writer = recordWriter(run.session.historyService, writes, { count: 0 }, false);
    await recordRequestRows(writer, WORKSPACE_ID, payload);
    run.observe("leaving: rebuild", data(payload.messages));
    run.observe("leaving: record writes", writes);
  } catch (error) {
    run.observe("leaving: build threw", String(error));
  }
}

/** Writes one row as its writer does (ROW_KINDS). */
async function appendRow(session: Session, row: PlanRow): Promise<void> {
  const id = `row-${session.nextSequence}`;
  await append(session, writtenRow(row, id, 1_000 + session.nextSequence));
}

/** One row as its writer writes it (ROW_KINDS). */
function writtenRow(row: PlanRow, id: string, timestamp: number): MuxMessage {
  const rows: Record<PlanRow["kind"], () => MuxMessage> = {
    warning: () =>
      createMuxMessage(id, "user", row.text, {
        timestamp,
        synthetic: true,
        uiVisible: true,
        muxMetadata: {
          type: "context-budget-warning",
          contextTokens: 80_000,
          maxTokens: 100_000,
          budgetTokens: 90_000,
        },
      }),
    synthetic: () => createMuxMessage(id, "user", row.text, { timestamp, synthetic: true }),
    hidden: () =>
      createMuxMessage(id, "user", row.text, {
        timestamp,
        muxMetadata: {
          type: WORKFLOW_TRIGGER_DISPLAY_METADATA_TYPE,
          rawCommand: row.text,
          runId: "wfr_1",
        },
      }),
    rejected: () =>
      createContextBudgetRejectedMessage(createMuxMessage(id, "user", row.text, { timestamp })),
    late: () => createMuxMessage(id, "user", row.text, { timestamp }),
  };
  return rows[row.kind]();
}

async function readHistory(historyService: HistoryService): Promise<MuxMessage[]> {
  const result = await historyService.getHistoryFromLatestBoundary(WORKSPACE_ID);
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/** Each row's [CONTINUE] record and the agent switch notes it records, as D1 reads them. */
function continueRecords(rows: readonly MuxMessage[]): RowRecord[] {
  return rows.map((row) => ({
    id: row.id,
    continueSent: row.metadata?.continueSent === true,
    notes: (row.metadata?.agentTransition ?? []).map((note) => note.text),
    continueRow:
      row.role === "user" &&
      row.parts.length === 1 &&
      row.parts[0].type === "text" &&
      row.parts[0].text === CONTINUE_SENTINEL,
    partial: row.role === "assistant" && row.metadata?.partial === true,
  }));
}

/**
 * The HistoryService a request's records write through (recordRequestRows's own parameter type,
 * which it hands recordSentContinue): each rewrite of chat.jsonl it makes goes to `writes`, with
 * whether its row recorded continueSent already and whether the write changes it in more than
 * that, read from chat.jsonl just before the write, and each read of its newest rows counts in
 * `reads`. With `fail`, the request's first write fails as HistoryService fails one: it returns
 * the error and writes nothing.
 */
function recordWriter(
  history: HistoryService,
  writes: RecordWrite[],
  reads: { count: number },
  fail: boolean
): Pick<HistoryService, "getLastMessages" | "updateHistory"> {
  return {
    getLastMessages: (workspaceId, n) => {
      reads.count++;
      return history.getLastMessages(workspaceId, n);
    },
    updateHistory: async (workspaceId, message) => {
      const stored = (await readHistory(history)).find((row) => row.id === message.id);
      writes.push({
        id: message.id,
        recorded: stored?.metadata?.continueSent === true,
        adds: stored == null || recordsOf(stored) !== recordsOf(message),
      });
      if (fail && writes.length === 1) return Err(FAILED_WRITE_ERROR);
      return history.updateHistory(workspaceId, message);
    },
  };
}

/** A row as JSON with sorted keys, without its continueSent: what else a record write changes. */
function recordsOf(row: MuxMessage): string {
  const { continueSent: _continueSent, ...metadata } = row.metadata ?? {};
  return JSON.stringify({ ...row, metadata }, (_key, value: unknown) =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value
  );
}

/** The warnings the log feed (what the Output tab shows) receives while `run` runs. */
async function warningsDuring(run: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const feed = subscribeLogFeed((event) => {
    if (event.type === "append" && event.entry.level === "warn") warnings.push(event.entry.message);
  });
  try {
    await run();
  } finally {
    feed.unsubscribe();
  }
  return warnings;
}

/**
 * As AgentSession.streamWithHistory does before every request: a history whose model-visible
 * tail is a complete reply (a resume after an answer) gets a persisted [CONTINUE] row.
 */
async function appendContinueAfterReply(session: Session, history: MuxMessage[]): Promise<boolean> {
  const last = history.findLast((message) => !isModelHiddenMessage(message));
  if (last?.role !== "assistant" || last.metadata?.partial === true) return false;
  const row = createMuxMessage(`user-${session.nextSequence}`, "user", "[CONTINUE]", {
    timestamp: 1_000 + session.nextSequence,
    synthetic: true,
  });
  const result = await session.historyService.appendToHistory(WORKSPACE_ID, row);
  if (!result.success) throw new Error(result.error);
  session.nextSequence = (row.metadata?.historySequence ?? session.nextSequence) + 1;
  return true;
}

/** The turn's MCP Apps context, as turnRequestBuilder builds the request-only row. */
function appContextMessage(text: string): MuxMessage {
  return createMuxMessage("mcp-app-context", "user", text, { synthetic: true });
}

/**
 * Each turn's request as turnRequestBuilder assembles it: under the turn's agent and with its MCP
 * Apps context, with the tools the agent switch note names, and on an exec turn the plan file
 * buildPlanInstructions reads for a plan handoff (the note sends it only after a plan reply).
 */
async function buildPayload(
  plan: Plan,
  turn: PlanTurn,
  history: MuxMessage[],
  tools: Record<string, Tool>,
  turnUserRowId?: string
) {
  const { modelString, routeProvider, providerForMessages } = routeOf(plan, turn);
  const planText = turn.agent === "exec" ? planFile(plan, turn.index) : null;
  return assemblePromptPayload({
    history,
    systemMessage: SYSTEM,
    volatileSystemSuffixLength: 0,
    tools,
    modelString,
    routeProvider,
    providerForMessages,
    effectiveThinkingLevel: turn.thinking ? "high" : "off",
    effectiveAgentId: turn.agent,
    toolNamesForSentinel: NOTE_TOOLS,
    ...(planText != null ? { planContentForTransition: planText } : {}),
    planFilePath: PLAN_PATH,
    ...(plan.wire === "anthropic" ? { anthropicCacheTtl: "1h" as const } : {}),
    workspaceId: WORKSPACE_ID,
    ...(turn.appContext != null
      ? { requestContextMessage: appContextMessage(turn.appContext) }
      : {}),
    tagHistoryItemIds: plan.tagIds,
    // As AgentSession's toolMediaRetryInput passes it, from a 413 until a turn completes.
    ...(turn.dropToolMedia ? { dropToolMedia: true } : {}),
    // As AgentSession passes a send's own user row (its preparation's inputPublication).
    ...(turnUserRowId != null ? { turnUserRowId } : {}),
    // As AgentSession sets it: a resume or retry sends rows that already went out.
    resumesTurn: turn.start === "resume",
  });
}

/** The records a request returns for its turn's row, as turnRequestBuilder's systemRecordsMetadata. */
function rowRecords(payload: SystemSectionRecords): SystemSectionRecords {
  return Object.fromEntries(
    SYSTEM_SECTION_RECORD_FIELDS.flatMap((field) =>
      payload[field] == null ? [] : [[field, payload[field]]]
    )
  ) as SystemSectionRecords;
}

/** The requests one turn makes: each completed step, then the stopped or failing request. */
function scriptFor(turn: PlanTurn): ScriptEntry[] {
  const entries: ScriptEntry[] = turn.steps.map((step) => ({ kind: "step", step }));
  if (turn.end.kind === "stop" && turn.partial != null) {
    // A step whose calls a Stop comes during streams whole: its calls hang instead (Running).
    entries.push({ kind: turn.partial.calls.length > 0 ? "step" : "hang", step: turn.partial });
  } else if (turn.end.kind === "error") {
    // The AI SDK retries a retryable status twice (maxRetries 2), so three replies surface it.
    const sends = 1 + sdkRetries(turn.end);
    for (let i = 0; i < sends; i++) entries.push({ kind: "error", status: turn.end.status });
  }
  return entries;
}

/** Observation form of a value: plain JSON data (the framework refuses class instances). */
function data(value: unknown): unknown {
  return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

/** One chat's live parts: the turns share them, as one workspace's turns do. */
interface ChatRun {
  plan: Plan;
  session: Session;
  scripted: Scripted;
  streamManager: StreamManager;
  /** The stopped step's wait: called with each streamed text delta and thinking end. */
  waiter:
    | ((
        event:
          | { type: "stream-delta"; delta: string }
          | { type: "reasoning-delta"; delta: string }
          | { type: "reasoning-end" }
          | { type: "tool-call-start"; toolCallId: string }
          | { type: "tool-call-end"; toolCallId: string }
      ) => void)
    | null;
  /** The calls the turn's Stop comes during, while that turn runs. */
  running: Running | null;
  observe: (checkpoint: string, value: unknown) => void;
}

/** Runs one chat and records every request it sends and every rebuild it makes. */
export async function driveChat(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const session = await openSession();
  const registry = new ToolCallDisplayRegistry();
  const streamManager = createStreamManagerForTests(session.historyService, {
    toolCallDisplayRegistry: registry,
  });
  const run: ChatRun = {
    plan,
    session,
    scripted: createScripted(plan),
    streamManager,
    waiter: null,
    running: null,
    observe,
  };
  const allTools = hangingTools(buildTools(plan.wire, registry), () => run.running);
  onTurnEngineEvent(streamManager, "stream-delta", (event) =>
    run.waiter?.({ type: "stream-delta", delta: event.delta })
  );
  onTurnEngineEvent(streamManager, "tool-call-start", (event) =>
    run.waiter?.({ type: "tool-call-start", toolCallId: event.toolCallId })
  );
  onTurnEngineEvent(streamManager, "tool-call-end", (event) =>
    run.waiter?.({ type: "tool-call-end", toolCallId: event.toolCallId })
  );
  onTurnEngineEvent(streamManager, "reasoning-end", () => run.waiter?.({ type: "reasoning-end" }));
  onTurnEngineEvent(streamManager, "reasoning-delta", (event) =>
    run.waiter?.({ type: "reasoning-delta", delta: event.delta })
  );
  try {
    if (plan.legacy != null) await appendLegacy(session, plan, plan.legacy);
    if (plan.deepRow != null) await appendDeepRow(session, plan, plan.deepRow);
    for (const turn of plan.turns) {
      const tools = plan.toolsChange ? toolsOf(allTools, turn) : allTools;
      if (!(await driveTurn(run, turn, tools))) return;
    }
    if (plan.switched != null) {
      // The user switches the chat's model: its next request goes to OpenAI Responses, with that
      // client's tools (no Anthropic server tool).
      run.plan = { ...plan, wire: "openai" };
      run.scripted = createScripted(run.plan, routeOf(run.plan, plan.switched));
      const switchedTools = hangingTools(buildTools("openai", registry), () => run.running);
      await driveTurn(run, plan.switched, switchedTools);
    }
  } finally {
    await session.cleanup();
  }
}

/** Writes a turn's rows, rebuilds its request and runs it; false when the build threw. */
async function driveTurn(run: ChatRun, turn: PlanTurn, tools: Record<string, Tool>) {
  const { plan, session, observe } = run;
  const label = `turn ${turn.index}`;
  for (const row of turn.before) await appendRow(session, row);
  const turnUserRowId = turn.user != null ? await appendUser(session, turn.user) : undefined;
  await session.historyService.commitPartial(WORKSPACE_ID);
  let history = await readHistory(session.historyService);
  if (await appendContinueAfterReply(session, history)) {
    history = await readHistory(session.historyService);
  }
  if (turn.index === 0 && plan.corrupt.length > 0) await buildDirect(run, turn, history, tools);
  if (turn.index === 0 && plan.allRowsLeave) await buildLeaving(run, turn, tools);
  let payload: Awaited<ReturnType<typeof buildPayload>>;
  const writes: RecordWrite[] = [];
  const reads = { count: 0 };
  let warnings: string[] = [];
  try {
    payload = await buildPayload(plan, turn, history, tools, turnUserRowId);
    const reloaded = await buildPayload(
      plan,
      turn,
      await readHistory(session.reload()),
      tools,
      turnUserRowId
    );
    observe(`${label}: rebuild`, data(payload.messages));
    observe(`${label}: reload`, data(reloaded.messages));
    // What turnRequestBuilder writes once the request is built, before the turn's empty row:
    // the newest row the request sends records its agent switch note, its new MCP Apps
    // context block and a [CONTINUE] this request ends with after it, in one write. It is
    // part of building the request, so a throw from it is a build that threw.
    warnings = await warningsDuring(() =>
      recordRequestRows(
        recordWriter(session.historyService, writes, reads, plan.failWrite === turn.index),
        WORKSPACE_ID,
        payload
      )
    );
  } catch (error) {
    observe(`${label}: build threw`, String(error));
    return false;
  }
  // What D1 reads: the newest row the request sends, and chat.jsonl's rows once the
  // request's records are written, before it goes out. What the record writes law reads:
  // each rewrite of chat.jsonl the request's records made; the record reads law, how often
  // they read its newest rows; the failed-write law, the warnings the log feed received
  // meanwhile.
  observe(`${label}: request ends after`, payload.providerRequestMessages.at(-1)?.id ?? null);
  observe(`${label}: rows`, continueRecords(await readHistory(session.historyService)));
  observe(`${label}: record writes`, writes);
  observe(`${label}: record reads`, reads.count);
  observe(`${label}: record warnings`, warnings);
  // Written after the request read history, before its assistant row.
  for (const row of turn.late) await appendRow(session, row);
  await runTurn(run, turn, payload, history);
  return true;
}

async function runTurn(
  run: ChatRun,
  turn: PlanTurn,
  payload: Awaited<ReturnType<typeof buildPayload>>,
  history: MuxMessage[]
): Promise<void> {
  const { plan, session, scripted, streamManager, observe } = run;
  const label = `turn ${turn.index}`;
  const { modelString } = routeOf(plan, turn);
  const requestHistorySequence = Math.max(
    -1,
    ...history.map((row) => row.metadata?.historySequence ?? -1)
  );
  const messageId = `assistant-${session.nextSequence}`;
  // The empty row turnRequestBuilder appends before the stream starts, with the record of a
  // request built with dropToolMedia (MuxMetadata.toolMediaDropped).
  const dropped = turn.dropToolMedia ? { toolMediaDropped: true } : {};
  const row = createMuxMessage(messageId, "assistant", "", {
    ...(requestHistorySequence >= 0 ? { requestHistorySequence } : {}),
    timestamp: 1_000 + session.nextSequence,
    model: modelString,
    agentId: turn.agent,
    ...dropped,
  });
  const placeholder = await session.historyService.appendToHistory(WORKSPACE_ID, row);
  if (!placeholder.success) throw new Error(placeholder.error);
  const historySequence = row.metadata?.historySequence ?? session.nextSequence;
  session.nextSequence = historySequence + 1;
  const before = scripted.bodies.length;
  scripted.script(scriptFor(turn));
  // A Stop comes once the stopped step's last block reached StreamManager, so the partial row
  // holds exactly what the plan says it streamed.
  const partial = turn.end.kind === "stop" ? turn.partial : null;
  const streamed = new Promise<void>((resolve) => {
    run.waiter = null;
    run.running = null;
    if (partial == null) return;
    if (partial.calls.length > 0) {
      // The Stop comes once an unanswered call runs and the whole step reached StreamManager:
      // each call's part, the result of each call that returned before it, and the text the
      // step streamed after its calls.
      const ids = new Set(partial.calls.map((call) => call.id));
      const returned = new Set(ids);
      for (const id of turn.unanswered) returned.delete(id);
      const seen = new Set<string>();
      const ended = new Set<string>();
      let textAfter = partial.textAfter == null;
      let started = false;
      const settle = () => {
        if (started && textAfter && seen.size === ids.size && ended.size === returned.size)
          resolve();
      };
      run.running = {
        ids: new Set(turn.unanswered),
        started: () => {
          started = true;
          settle();
        },
      };
      run.waiter = (event) => {
        if (event.type === "tool-call-start" && ids.has(event.toolCallId))
          seen.add(event.toolCallId);
        if (event.type === "tool-call-end" && returned.has(event.toolCallId))
          ended.add(event.toolCallId);
        // Every step's text after its calls is the same text: the stopped step's comes in its request.
        if (
          event.type === "stream-delta" &&
          event.delta === partial.textAfter &&
          scripted.bodies.length - before === turn.steps.length + 1
        )
          textAfter = true;
        settle();
      };
    } else if (partial.text != null) {
      const text = partial.text;
      run.waiter = (event) => {
        if (event.type === "stream-delta" && event.delta === text) resolve();
      };
    } else if (partial.reasoning === "unsigned") {
      // A reasoning the Stop cut: its text reached StreamManager, its end never comes.
      const stoppedStepRequest = turn.steps.length + 1;
      run.waiter = (event) => {
        if (
          event.type === "reasoning-delta" &&
          event.delta === partial.reasoningText &&
          scripted.bodies.length - before === stoppedStepRequest
        )
          resolve();
      };
    } else if (partial.reasoning !== "none") {
      // The stopped step's own reasoning-end: each earlier step of the turn that thought ends its
      // thinking too, and a Stop there cuts that step short (its parallel calls, its answer).
      const stoppedStepRequest = turn.steps.length + 1;
      run.waiter = (event) => {
        if (
          event.type === "reasoning-end" &&
          scripted.bodies.length - before === stoppedStepRequest
        )
          resolve();
      };
    } else {
      void scripted.hung().then(resolve);
    }
  });
  const streamToken = streamManager.generateStreamToken();
  const executionScope = { workspaceId: WORKSPACE_ID, messageId, token: streamToken };
  const thinkingLevel = turn.thinking ? "high" : "off";
  const providerOptions =
    plan.wire === "anthropic"
      ? turn.thinking
        ? { anthropic: { thinking: { type: "adaptive" as const } } }
        : {}
      : buildProviderOptions(
          modelString,
          thinkingLevel,
          history,
          undefined,
          // As Settings passes the Zero Data Retention setting (providers.jsonc openai.store).
          plan.store ? {} : { openai: { store: false } },
          WORKSPACE_ID
        );
  const started = await streamManager.startStream({
    workspaceId: WORKSPACE_ID,
    messageId,
    model: scripted.model,
    modelString,
    messages: payload.messages,
    system: payload.system,
    tools: payload.tools && withExecutionScope(payload.tools, executionScope),
    providedStreamToken: streamToken,
    executionScope,
    providerOptions,
    historySequence,
    // What turnRequestBuilder records on the row: the agent and the request's records
    // (rowSystemRecords), which later rebuilds read back.
    initialMetadata: {
      requestHistorySequence,
      agentId: turn.agent,
      ...rowRecords(payload),
      ...dropped,
    },
    thinkingLevel,
    runtime: createRuntime({ type: "local", srcBaseDir: "/tmp" }),
    providedRuntimeTempDir: "",
  });
  if (!started.success) {
    observe(`${label}: outcome`, { status: "not started", error: data(started.error) });
    return;
  }
  if (partial != null) {
    await Promise.race([streamed, started.data.completion]);
    await streamManager.stopStream(WORKSPACE_ID);
  }
  const completion = await started.data.completion;
  run.waiter = null;
  run.running = null;
  observe(`${label}: sent`, data(scripted.bodies.slice(before)));
  observe(
    `${label}: outcome`,
    completion.status === "failed"
      ? { status: completion.status, error: completion.streamError.errorType }
      : { status: completion.status }
  );
}

/**
 * Drives `plan` once per process, on its first read, and replays what it observed to every law
 * that reads it: driving is deterministic (the scripted provider, ids from the plan), and a chat
 * costs about half a second, so the five laws share one drive of each history.
 */
const drives = new Map<string, Promise<{ checkpoint: string; value: unknown }[]>>();
export async function replayChat(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const key = JSON.stringify(plan);
  let drive = drives.get(key);
  if (drive === undefined) {
    const observed: { checkpoint: string; value: unknown }[] = [];
    // A throw out of production (a history read or write) is an observation, so the laws judge
    // it: the turn it cut short has no outcome, and the turns after it no rebuild.
    drive = driveChat(plan, (checkpoint, value) => observed.push({ checkpoint, value })).then(
      () => observed,
      (error: unknown) => [...observed, { checkpoint: "drive threw", value: String(error) }]
    );
    drives.set(key, drive);
  }
  for (const observation of await drive) observe(observation.checkpoint, observation.value);
}

/**
 * The failed-write law's drive: the chat with the record write its plan fails, then the same chat
 * with every write working, whose observations carry the prefix `working: `.
 */
export async function replayFailedWrite(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  await replayChat(plan, observe);
  await replayChat({ ...plan, failWrite: null }, (checkpoint, value) =>
    observe(`working: ${checkpoint}`, value)
  );
}
