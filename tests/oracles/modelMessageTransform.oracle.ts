/**
 * This oracle owns the promise that the stage which turns a chat's model messages into a provider
 * request (`sanitizeAssistantModelMessages`, then `transformModelMessages`) builds a request the
 * provider accepts and replays each response as it was sent. It checks the request body that the
 * real Anthropic and OpenAI SDKs build from the stage's output, and for other providers, which no
 * SDK here builds a request for, the stage's output itself. It owns both functions and the
 * transform's passes.
 *
 * ```ts
 * stage(history, config) // → a request body the SDK builds without throwing
 * stage([user, step(P1, A, P2, B), results(A, B)]) // → assistant[P1, A, P2, B] user[result A, result B]
 * stage([step(A), user, step(B), results(B, A)]) // → B and its result only: A was not answered in place
 * stage([user("a"), user("b")]) // → blocks "a", "b" of one Anthropic message; two OpenAI items
 * stage([user("a"), user("b")], "google") // → one user message, text "a\nb"
 * stage([user, step(text, P1, A), results(A)], "manual") // → assistant[P1, text, A]
 * stage([user, step(text, P1, A), results(A)], "adaptive") // → assistant[text, P1, A]
 * stage([poll(t1), waiting(t1), poll(t1), waiting(t1)]) // → the last poll(t1) and its result only
 * stage([user, step(text), summary(text)], "anthropic") // → one assistant message, both texts
 * transformModelMessages(input, provider) // → input as it was
 * ```
 *
 * Why must a response that calls two tools, thinking before each call, come back as one assistant
 * message? Inside its turn, every later step's request repeated it as the SDK built it: the
 * response's content unchanged as one assistant message, then one tool result for each call. The
 * next turn rebuilds the same response from chat.jsonl. Cut at the thinking block between the
 * calls, two parallel calls replay as two rounds, the prompt cache misses from there, and on
 * models that bind thinking to its prefix the second block's prefix is not the one it was signed
 * against.
 *
 * Four parts make the behavior. The step: one model message per response, which the history
 * rebuild produces by restoring each row's step boundaries before conversion, with its tool
 * message right after it. Answered in place: a call is answered only by a result in the tool
 * message right after its step. The open turn: the assistant messages after the last user message
 * that no tool result joins, which is the turn a request continues ("A tool-use loop is one
 * assistant turn"). The poll run: `task_await` polls of one input whose results show no progress,
 * next to each other in the request once the stage removed what lay between them.
 *
 * For every history, well-formed or corrupt, and every config: the stage returns and the SDK builds
 * the request ("no throw"); every tool_use is answered in the next message, every tool_result
 * answers a tool_use in the message before it and precedes the message's other blocks, and the calls
 * on the wire are exactly the calls answered in place ("tool calls answered in place"); no message is
 * empty and no text block is empty or, in assistant text, whitespace only, the final assistant
 * message excepted ("no empty block"); every user text and file reaches the wire whole and in order,
 * and user messages that meet stay apart: separate blocks of one Anthropic message, separate OpenAI
 * input items ("user text stays"); for other providers, user messages that meet become one message
 * of the stage's output, texts joined with "\n" where text meets text ("other providers merge user
 * messages that meet"); with Anthropic thinking on, the thinking and redacted_thinking blocks are exactly the
 * history's replayable blocks, with their text, signature and order ("thinking goes back
 * unchanged"); each step reaches the wire as the SDK sent it within its turn, minus what the stage
 * removes, with its tool results first in the next message, and only manual thinking moves the
 * thinking of the open turn's first message to its front ("one response, one message"); each poll
 * run keeps only its last poll and that poll's result, a poll being a message of only the call
 * whose result shows every task still waiting with no output ("a poll run keeps its last poll");
 * with Anthropic, the stage's output has no text-only assistant message right after an assistant
 * message without a tool call ("assistant text merges"); and the stage leaves its input as it was
 * ("input stays as given"). What the stage removes: whitespace-only text, reasoning the provider
 * cannot replay, calls and results not answered in place, every reasoning part when stripping,
 * reasoning-only messages for OpenAI and for Anthropic without thinking, and every poll of a run but
 * its last.
 *
 * The model reads the generated history as the wire rules state it: a thinking block is a run of
 * reasoning parts closed by a signed part, a redacted part is a block of its own, and a run that no
 * signed part closes is not replayable; a text block is a run of text parts. From that it predicts
 * the rows the stage must send and renders them as the SDK sends them: consecutive messages of one
 * wire role grouped, a tool message as tool_result blocks, the final assistant text trimmed. The
 * driver builds each history's model messages, runs the stage, and records the input after the
 * call, each output message's role and part types (the SDK sends consecutive assistant messages as
 * one, so only the stage's output shows where one ends), and the request body the SDK builds
 * through a fake fetch. Constructed histories put each documented response shape, thinking between
 * calls, a text-first step in an open turn, a streamed signed run, a redacted block, an interrupted
 * step before `[CONTINUE]`, poll runs (whole, across a row or part the stage removes, and next to a
 * pair shaped like a poll that is none), every result form, a summary row before the first prompt,
 * synthetic rows after a step, three user messages next to a file, and each corruption into every
 * campaign.
 *
 * Limits: a row persisted without step boundaries (`stepStartPartIndices`) is split before
 * conversion, outside this stage. Whitespace-only user text is kept as written. A call ID is used
 * once. Reasoning-only messages are judged for OpenAI and Anthropic, not for other providers; for
 * those, only their user messages are judged, at the stage's output, with Google standing for all.
 * Provider-executed tool calls and results inside an assistant message are not generated, nor is a
 * `backgrounded` task in a poll's result.
 */

import fc from "fast-check";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type ModelMessage } from "ai";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import { transformModelMessages } from "@/browser/utils/messages/modelMessageTransform";
import { sanitizeAssistantModelMessages } from "@/node/services/messagePipeline";

// The SDK prints each warning (a reasoning part it drops, say) unless this is off.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-05";
const DECISION_2 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06";
const DECISION_D8 =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06 (recommendations approved), applied by the oracle program lead under his delegation, 2026-12-08";
const LEAD =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
const MESSAGES_DOC = "https://platform.claude.com/docs/en/api/messages";
const TOOL_CALLS_DOC =
  "https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls";
const THINKING_DOC = "https://platform.claude.com/docs/en/build-with-claude/thinking";
const EXTENDED_THINKING_DOC =
  "https://platform.claude.com/docs/en/build-with-claude/extended-thinking";
const FUNCTION_CALLING_DOC = "https://platform.openai.com/docs/guides/function-calling";

// ---------------------------------------------------------------------------------------------
// Configs: the provider and thinking mode a request is built for, as messagePipeline.ts passes them.
// ---------------------------------------------------------------------------------------------

const CONFIGS = [
  "anthropic off",
  "anthropic strip",
  "anthropic manual",
  "anthropic adaptive",
  "openai",
  "openai zdr",
] as const;
/** The configs whose request a real SDK here builds: every law but one judges that request. */
type WireConfig = (typeof CONFIGS)[number];
/**
 * A provider other than Anthropic and OpenAI, Google standing for every one of them: the stage
 * treats them alike (the merge of user messages that meet, every reasoning part kept). No SDK here
 * builds its request, so its law reads the stage's output.
 */
const OTHER = "google";
type Config = WireConfig | typeof OTHER;

/**
 * OpenAI with server-side storage (the SDK's default `store`) sends each reasoning item as an
 * `item_reference` by its ID; with `store: false` (ZDR) it sends the item itself, its encrypted
 * content and its summary text.
 */
const isOpenAI = (config: Config): config is "openai" | "openai zdr" =>
  config === "openai" || config === "openai zdr";

/** Anthropic thinking on: replayable blocks stay, and reasoning-only messages stay with them. */
const THINKING_ON: ReadonlySet<Config> = new Set(["anthropic manual", "anthropic adaptive"]);

/** The stage's own thinking option per config; thinking off passes none, the option's default. */
const STAGE_THINKING = {
  "anthropic off": undefined,
  "anthropic strip": "strip",
  "anthropic manual": "manual",
  "anthropic adaptive": "adaptive",
  openai: undefined,
  "openai zdr": undefined,
  google: undefined,
} as const satisfies Record<Config, string | undefined>;

/** The stage under test: what messagePipeline.ts runs between conversion and cache control. */
function stage(messages: ModelMessage[], config: Config): ModelMessage[] {
  const anthropicThinking = STAGE_THINKING[config];
  return transformModelMessages(
    sanitizeAssistantModelMessages(messages),
    config === OTHER ? OTHER : isOpenAI(config) ? "openai" : "anthropic",
    anthropicThinking === undefined ? undefined : { anthropicThinking }
  );
}

// The SDK's request for the Anthropic configs: a manual budget on a model that takes one, adaptive
// thinking on one that takes only that, none at off.
const SDK_THINKING = {
  "anthropic off": undefined,
  "anthropic strip": undefined,
  "anthropic manual": { type: "enabled", budgetTokens: 2000 },
  "anthropic adaptive": { type: "adaptive" },
} as const;
const ANTHROPIC_REPLY = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-4-5",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};
const OPENAI_REPLY = {
  id: "resp_1",
  object: "response",
  created_at: 0,
  status: "completed",
  model: "gpt-5",
  output: [
    {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 1,
    output_tokens: 1,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  },
};

/** The driver's record of one call: its result, or the error it threw. */
type Outcome<T> = { returned: T } | { threw: string };
function thrown(error: unknown): { threw: string } {
  return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
}

/**
 * The messages (Anthropic) or input items (OpenAI) of the request body that the real SDK builds
 * for `messages`, captured by a fetch that answers every request with a fixed reply.
 */
async function wireOf(messages: ModelMessage[], config: WireConfig): Promise<Outcome<unknown>> {
  let body: { messages?: unknown; input?: unknown } = {};
  const reply = isOpenAI(config) ? OPENAI_REPLY : ANTHROPIC_REPLY;
  const fetch = ((_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body)) as typeof body;
    return Promise.resolve(
      new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
  }) as unknown as typeof globalThis.fetch;
  try {
    if (isOpenAI(config)) {
      const model = createOpenAI({ apiKey: "oracle", fetch }).responses("gpt-5");
      await generateText({
        model,
        messages,
        maxRetries: 0,
        ...(config === "openai zdr" && { providerOptions: { openai: { store: false } } }),
      });
      return { returned: body.input };
    }
    const thinking = SDK_THINKING[config];
    const model = createAnthropic({ apiKey: "oracle", fetch })(
      config === "anthropic adaptive" ? "claude-opus-5-5" : "claude-opus-4-5"
    );
    await generateText({
      model,
      messages,
      maxRetries: 0,
      ...(thinking !== undefined && { providerOptions: { anthropic: { thinking } } }),
    });
    return { returned: body.messages };
  } catch (error) {
    return thrown(error);
  }
}

// ---------------------------------------------------------------------------------------------
// The history grammar: turns of a user prompt and the rows its turn added, in the shapes the
// history rebuild produces (one assistant message per step, its tool message right after it, an
// extracted-media user row after that), plus the corruptions self-healing must survive.
// ---------------------------------------------------------------------------------------------

/**
 * How a thinking block was persisted: signed (the signature on its last streamed part), redacted
 * (one opaque part), unsigned (the stream stopped before the signature), or, for OpenAI, an item
 * (always replayable), its item ID on every part or on its first part only (its encrypted
 * content, for ZDR, on its first part).
 */
type ThinkingKind = "signed" | "redacted" | "unsigned" | "item" | "first-part item";
type ToolName = "bash" | "task_await";

/** One block of a response, as the provider streamed it: its parts are its deltas. */
type Block =
  | { type: "text"; deltas: readonly string[] }
  | { type: "thinking"; kind: ThinkingKind; n: number; deltas: readonly string[] }
  | { type: "call"; id: string; tool: ToolName; task: number };
type ThinkingBlock = Extract<Block, { type: "thinking" }>;
type CallBlock = Extract<Block, { type: "call" }>;

/**
 * A tool result: a step's text output, or a poll's result that reports progress or none, in one
 * of its forms (`form` picks one of PROGRESS_OUTPUTS or NO_PROGRESS_OUTPUTS).
 */
interface ToolResult {
  id: string;
  tool: ToolName;
  task: number;
  output: "text" | "progress" | "no progress";
  form: number;
}
type UserPart = { type: "text"; text: string } | { type: "file" };

/** One model message of the history; `asString` sends a single text as string content. */
type Row =
  | { role: "user"; parts: readonly UserPart[]; asString: boolean }
  | { role: "assistant"; blocks: readonly Block[]; asString: boolean }
  | { role: "tool"; results: readonly ToolResult[] };

// Assistant text blocks, each as its streamed deltas: a whitespace-only delta before text stays
// part of its block, and a block of only whitespace is one the stage removes.
const STEP_TEXTS: readonly (readonly string[])[] = [
  ["Sure."],
  ["Let me ", "check."],
  ["\n\n", "Here is the plan."],
  ["  padded  "],
  ["line one\n", "line two"],
  ["\n\n"],
  [""],
  [" ", "\n"],
];
// Prompts, a whitespace-only one among them (kept as written).
const USER_TEXTS = ["hello", "second line\nthird", "  spaced  ", "ünïcode ✓", "   ", "Run it."];
// Synthetic assistant rows (a sub-agent report, a branch summary) are text only.
const SYNTHETIC_TEXTS = ["Report: all tests pass.", "Summary of the branch.\n"];
// Corrupt rows: assistant rows of no parts, an empty text, whitespace only, and the same as string
// content; and a user row with no part, which a persisted user row with no text or file part
// converts to (ai convert-to-model-messages.ts keeps only those).
const EMPTY_ROWS: readonly {
  role: "assistant" | "user";
  deltas: readonly string[];
  asString: boolean;
}[] = [
  { role: "assistant", deltas: [], asString: false },
  { role: "assistant", deltas: [""], asString: false },
  { role: "assistant", deltas: ["\n\n"], asString: false },
  { role: "assistant", deltas: [""], asString: true },
  { role: "assistant", deltas: [" \n"], asString: true },
  { role: "user", deltas: [], asString: false },
];
const EMPTY_USER_ROW = EMPTY_ROWS.findIndex((form) => form.role === "user");
const MEDIA_TEXT = "[1 image from the tool result]";
const CONTINUE_TEXT = "[CONTINUE]";
// The text a model may write before a poll's call (so that message is not a lone poll).
const OPENER = "Waiting for the task.";
const awaitResults = (results: (Record<string, string | number> | null)[]) => ({
  type: "json" as const,
  value: { results },
});
// `task_await` results without progress: every task still queued, starting, running or awaiting
// its report, with no output (the statuses of TaskAwaitToolActiveResultSchema, toolDefinitions.ts,
// of a task that has not reported; the coalescing pass drops polls "When there's no new output").
const NO_PROGRESS_OUTPUTS = [
  (taskId: string) => awaitResults([{ taskId, status: "running" }]),
  (taskId: string) => awaitResults([{ taskId, status: "queued" }]),
  (taskId: string) => awaitResults([{ taskId, status: "starting" }]),
  (taskId: string) => awaitResults([{ taskId, status: "awaiting_report", elapsed_ms: 1200 }]),
  (taskId: string) => awaitResults([{ taskId, status: "running", output: "" }]),
];
// Results with progress, or that the pass cannot read as none: a finished or interrupted task,
// new output, one of two tasks done, a text result, and corrupt or error results that carry no
// task status to read (JSON null, a null entry, an error result holding a waiting task).
const PROGRESS_OUTPUTS = [
  (taskId: string) => awaitResults([{ taskId, status: "completed", reportMarkdown: "done" }]),
  (taskId: string) => awaitResults([{ taskId, status: "running", output: "line 1" }]),
  (taskId: string) => awaitResults([{ taskId, status: "interrupted" }]),
  (taskId: string) =>
    awaitResults([
      { taskId, status: "running" },
      { taskId: "t9", status: "completed", reportMarkdown: "done" },
    ]),
  (taskId: string) => ({ type: "text" as const, value: `${taskId} is still running.` }),
  () => ({ type: "json" as const, value: null }),
  (taskId: string) => awaitResults([{ taskId, status: "running" }, null]),
  (taskId: string) => ({
    type: "error-json" as const,
    value: { results: [{ taskId, status: "running" }] },
  }),
];
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

interface ThinkingGen {
  kind: "signed" | "redacted" | "unsigned";
  deltas: number;
}
/** How a step's tool message arrives: answered, or one of the corruptions. */
type Corruption =
  | "answered"
  | "lost tool message"
  | "lost result"
  | "orphan result"
  | "misplaced result"
  | "repeated result";
/** A response in the documented order T? X? (T? C)*: thinking, text, then calls with their thinking. */
interface ResponseGen {
  kind: "response";
  lead: ThinkingGen[];
  text: number | null;
  calls: (ThinkingGen | null)[];
  results: Corruption;
  media: boolean;
}
/**
 * `count` identical polls, the one at `progressAt` reporting progress; `forms` picks each result's
 * form. `tool` is `task_await`, or `bash` for the same shape from a tool that does not poll tasks.
 * `first`: what the first poll's message holds besides its call, a text before it, an unsigned
 * thinking run before it (the stream stopped before the signature), or a second call after it.
 */
interface PollsGen {
  kind: "polls";
  tool: ToolName;
  task: number;
  count: number;
  progressAt: number | null;
  forms: readonly number[];
  first: "alone" | "after a text" | "after unsigned thinking" | "with a second call";
}
interface SyntheticGen {
  kind: "synthetic";
  text: number;
  asString: boolean;
}
interface EmptyGen {
  kind: "empty row";
  form: number;
}
/** A step the user stopped while it thought (and maybe wrote), then the `[CONTINUE]` sentinel. */
interface InterruptedGen {
  kind: "interrupted";
  deltas: number;
  text: number | null;
}
type RowGen = ResponseGen | PollsGen | SyntheticGen | EmptyGen | InterruptedGen;
/** A prompt as one to three user messages; the first may carry a file or be string content. */
interface PromptGen {
  texts: number[];
  file: boolean;
  asString: boolean;
}
interface TurnGen {
  prompt: PromptGen;
  rows: RowGen[];
}
/**
 * `ending`: a new prompt (the next turn's request) or none (the request continues the turn).
 * `opening`: what comes before the first prompt: nothing, a corrupt tool message, or an assistant
 * text row (a compaction summary is one, compactionHandler.ts).
 */
interface History {
  config: Config;
  turns: TurnGen[];
  ending: "new prompt" | "in turn";
  opening: "nothing" | "an orphan tool message" | "a summary row";
}

const thinkingArb: fc.Arbitrary<ThinkingGen> = fc.record({
  kind: fc.oneof(
    { arbitrary: fc.constant("signed" as const), weight: 4 },
    { arbitrary: fc.constant("redacted" as const), weight: 1 },
    { arbitrary: fc.constant("unsigned" as const), weight: 1 }
  ),
  deltas: fc.integer({ min: 1, max: 3 }),
});
const corruptionArb: fc.Arbitrary<Corruption> = fc.oneof(
  { arbitrary: fc.constant("answered" as const), weight: 12 },
  { arbitrary: fc.constant("lost tool message" as const), weight: 1 },
  { arbitrary: fc.constant("lost result" as const), weight: 1 },
  { arbitrary: fc.constant("orphan result" as const), weight: 1 },
  { arbitrary: fc.constant("misplaced result" as const), weight: 1 },
  { arbitrary: fc.constant("repeated result" as const), weight: 1 }
);
const stepTextArb = fc.option(fc.nat({ max: STEP_TEXTS.length - 1 }), { nil: null });
const responseArb: fc.Arbitrary<ResponseGen> = fc.record({
  kind: fc.constant("response" as const),
  lead: fc.array(thinkingArb, { maxLength: 2 }),
  text: stepTextArb,
  calls: fc.array(fc.option(thinkingArb, { nil: null }), { maxLength: 3 }),
  results: corruptionArb,
  media: fc.boolean(),
});
const pollsArb: fc.Arbitrary<PollsGen> = fc.record({
  kind: fc.constant("polls" as const),
  tool: fc.oneof(
    { arbitrary: fc.constant("task_await" as const), weight: 4 },
    { arbitrary: fc.constant("bash" as const), weight: 1 }
  ),
  task: fc.nat({ max: 1 }),
  count: fc.integer({ min: 1, max: 3 }),
  progressAt: fc.option(fc.nat({ max: 2 }), { nil: null }),
  forms: fc.array(fc.nat({ max: 39 }), { minLength: 3, maxLength: 3 }),
  first: fc.oneof(
    { arbitrary: fc.constant("alone" as const), weight: 4 },
    { arbitrary: fc.constant("after a text" as const), weight: 1 },
    { arbitrary: fc.constant("after unsigned thinking" as const), weight: 1 },
    { arbitrary: fc.constant("with a second call" as const), weight: 1 }
  ),
});
const syntheticArb: fc.Arbitrary<SyntheticGen> = fc.record({
  kind: fc.constant("synthetic" as const),
  text: fc.nat({ max: SYNTHETIC_TEXTS.length - 1 }),
  asString: fc.boolean(),
});
const emptyArb: fc.Arbitrary<EmptyGen> = fc.record({
  kind: fc.constant("empty row" as const),
  form: fc.nat({ max: EMPTY_ROWS.length - 1 }),
});
const interruptedArb: fc.Arbitrary<InterruptedGen> = fc.record({
  kind: fc.constant("interrupted" as const),
  deltas: fc.integer({ min: 1, max: 3 }),
  text: stepTextArb,
});
const rowArb: fc.Arbitrary<RowGen> = fc.oneof(
  { arbitrary: responseArb, weight: 8 },
  { arbitrary: pollsArb, weight: 1 },
  { arbitrary: syntheticArb, weight: 1 },
  { arbitrary: emptyArb, weight: 1 },
  { arbitrary: interruptedArb, weight: 1 }
);
const promptArb: fc.Arbitrary<PromptGen> = fc.record({
  texts: fc.array(fc.nat({ max: USER_TEXTS.length - 1 }), { minLength: 1, maxLength: 3 }),
  file: fc.boolean(),
  asString: fc.boolean(),
});
const historyArbFor = (config: fc.Arbitrary<Config>): fc.Arbitrary<History> =>
  fc.record({
    config,
    turns: fc.array(fc.record({ prompt: promptArb, rows: fc.array(rowArb, { maxLength: 4 }) }), {
      minLength: 1,
      maxLength: 3,
    }),
    ending: fc.constantFrom("new prompt" as const, "in turn" as const),
    opening: fc.oneof(
      { arbitrary: fc.constant("nothing" as const), weight: 12 },
      { arbitrary: fc.constant("an orphan tool message" as const), weight: 1 },
      { arbitrary: fc.constant("a summary row" as const), weight: 1 }
    ),
  });
const historyArb = historyArbFor(fc.constantFrom(...CONFIGS));
/** Histories for a provider other than Anthropic and OpenAI. */
const otherHistoryArb = historyArbFor(fc.constant(OTHER));

// ---------------------------------------------------------------------------------------------
// The plan: the history's rows, each block with its identity (`n`) and every call with a unique ID.
// ---------------------------------------------------------------------------------------------

/** Corruptions and boundary shapes the plan holds, for reach. */
type Mark =
  | "a lost tool message"
  | "a lost result"
  | "an orphan result"
  | "a result in a later tool message"
  | "a repeated result"
  | "an empty row"
  | "an interrupted step before [CONTINUE]";
interface Plan {
  config: Config;
  rows: readonly Row[];
  marks: ReadonlySet<Mark>;
}

/**
 * A response's blocks as the wire rules read its parts: a thinking block runs until a signed part
 * closes it, so an unsigned run right before another run (not a redacted block) belongs to it.
 */
function readThinking(blocks: readonly Block[]): Block[] {
  const read: Block[] = [];
  for (const block of blocks) {
    const last = read.at(-1);
    if (
      block.type === "thinking" &&
      block.kind !== "redacted" &&
      last?.type === "thinking" &&
      last.kind === "unsigned"
    ) {
      read[read.length - 1] = { ...block, deltas: [...last.deltas, ...block.deltas] };
    } else {
      read.push(block);
    }
  }
  return read;
}

/** A result that a corruption carries to the next step's tool message. */
interface Carried {
  result: ToolResult;
  mark: "a result in a later tool message" | "a repeated result";
}

function resolve(history: History): Plan {
  const openai = isOpenAI(history.config);
  const rows: Row[] = [];
  const marks = new Set<Mark>();
  let next = 0;
  let carried: Carried[] = [];

  const thinking = (gen: ThinkingGen): ThinkingBlock => {
    const n = next++;
    // OpenAI: every reasoning block is an item; Anthropic: a redacted block is one empty part.
    const kind: ThinkingKind = openai
      ? gen.kind === "unsigned"
        ? "first-part item"
        : "item"
      : gen.kind;
    const count = kind === "redacted" ? 1 : gen.deltas;
    const deltas = Array.from({ length: count }, (_, index) =>
      kind === "redacted" ? "" : `t${n}${"abc"[index]} `
    );
    return { type: "thinking", kind, n, deltas };
  };
  const text = (index: number): Block => ({ type: "text", deltas: STEP_TEXTS[index] });
  const call = (tool: ToolName, task: number): CallBlock => ({
    type: "call",
    id: `c${next++}`,
    tool,
    task,
  });
  const user = (texts: readonly string[], asString = false, file = false): Row => ({
    role: "user",
    parts: [
      ...texts.map((t): UserPart => ({ type: "text", text: t })),
      ...(file ? [{ type: "file" } as const] : []),
    ],
    asString,
  });

  const response = (gen: ResponseGen) => {
    const calls: CallBlock[] = [];
    const blocks: Block[] = [
      ...gen.lead.map(thinking),
      ...(gen.text === null ? [] : [text(gen.text)]),
      ...gen.calls.flatMap((before) => {
        const c = call("bash", 0);
        calls.push(c);
        return before === null ? [c] : [thinking(before), c];
      }),
    ];
    rows.push({ role: "assistant", blocks: readThinking(blocks), asString: false });
    // A step without calls has no tool message, unless an orphan result makes one of its own.
    if (calls.length === 0 && gen.results !== "orphan result") return;
    let own: ToolResult[] = calls.map((c) => ({
      id: c.id,
      tool: "bash",
      task: 0,
      output: "text",
      form: 0,
    }));
    const incoming = carried;
    carried = [];
    switch (gen.results) {
      case "answered":
        break;
      case "lost tool message":
        marks.add("a lost tool message");
        carried = incoming;
        return;
      case "lost result":
        marks.add("a lost result");
        own = own.slice(1);
        break;
      case "orphan result":
        marks.add("an orphan result");
        own = [...own, { id: `ghost${next++}`, tool: "bash", task: 0, output: "text", form: 0 }];
        break;
      case "misplaced result":
        carried = [{ result: own[0], mark: "a result in a later tool message" }];
        own = own.slice(1);
        break;
      case "repeated result":
        carried = [{ result: own[0], mark: "a repeated result" }];
        break;
    }
    for (const { mark } of incoming) marks.add(mark);
    const results = [...own, ...incoming.map(({ result }) => result)];
    if (results.length === 0) return;
    rows.push({ role: "tool", results });
    if (gen.media) rows.push(user([MEDIA_TEXT], false, true));
  };

  const add = (gen: RowGen) => {
    switch (gen.kind) {
      case "response":
        return response(gen);
      case "polls":
        for (let index = 0; index < gen.count; index++) {
          const first = index === 0 ? gen.first : "alone";
          const before: Block[] =
            first === "after a text"
              ? [{ type: "text", deltas: [OPENER] }]
              : first === "after unsigned thinking"
                ? [thinking({ kind: "unsigned", deltas: 1 })]
                : [];
          const c = call(gen.tool, gen.task);
          const second = first === "with a second call" ? [call("bash", 0)] : [];
          rows.push({ role: "assistant", blocks: [...before, c, ...second], asString: false });
          const output = index === gen.progressAt ? "progress" : "no progress";
          rows.push({
            role: "tool",
            results: [
              { id: c.id, tool: gen.tool, task: gen.task, output, form: gen.forms[index] },
              ...second.map(
                (s): ToolResult => ({
                  id: s.id,
                  tool: "bash",
                  task: 0,
                  output: "text",
                  form: 0,
                })
              ),
            ],
          });
        }
        return;
      case "synthetic":
        rows.push({
          role: "assistant",
          blocks: [{ type: "text", deltas: [SYNTHETIC_TEXTS[gen.text]] }],
          asString: gen.asString,
        });
        return;
      case "empty row": {
        marks.add("an empty row");
        const form = EMPTY_ROWS[gen.form];
        rows.push(
          form.role === "user"
            ? user([])
            : {
                role: "assistant",
                blocks: form.deltas.length === 0 ? [] : [{ type: "text", deltas: form.deltas }],
                asString: form.asString,
              }
        );
        return;
      }
      case "interrupted":
        marks.add("an interrupted step before [CONTINUE]");
        rows.push({
          role: "assistant",
          blocks: [
            thinking({ kind: "unsigned", deltas: gen.deltas }),
            ...(gen.text === null ? [] : [text(gen.text)]),
          ],
          asString: false,
        });
        rows.push(user([CONTINUE_TEXT]));
        return;
    }
  };

  if (history.opening === "an orphan tool message") {
    // A tool message with no step before it: its result answers no call.
    marks.add("an orphan result");
    rows.push({
      role: "tool",
      results: [{ id: `ghost${next++}`, tool: "bash", task: 0, output: "text", form: 0 }],
    });
  }
  if (history.opening === "a summary row") {
    rows.push({
      role: "assistant",
      blocks: [{ type: "text", deltas: [SYNTHETIC_TEXTS[1]] }],
      asString: false,
    });
  }
  for (const turn of history.turns) {
    turn.prompt.texts.forEach((index, position) => {
      const first = position === 0;
      rows.push(
        user(
          [USER_TEXTS[index]],
          first && !turn.prompt.file && turn.prompt.asString,
          first && turn.prompt.file
        )
      );
    });
    turn.rows.forEach(add);
  }
  if (history.ending === "new prompt") rows.push(user(["Next question."]));
  return { config: history.config, rows, marks };
}

// ---------------------------------------------------------------------------------------------
// The driver's input: each row as the model message conversion produces it, per config.
// ---------------------------------------------------------------------------------------------

type AssistantPart = Exclude<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  string
>[number];

function reasoningParts(block: ThinkingBlock): AssistantPart[] {
  return block.deltas.map((text, index): AssistantPart => {
    const last = index === block.deltas.length - 1;
    switch (block.kind) {
      case "signed":
        return last
          ? {
              type: "reasoning",
              text,
              providerOptions: { anthropic: { signature: `SIG-${block.n}` } },
            }
          : { type: "reasoning", text };
      case "redacted":
        return {
          type: "reasoning",
          text: "",
          providerOptions: { anthropic: { redactedData: `RD-${block.n}` } },
        };
      case "unsigned":
        return { type: "reasoning", text };
      case "item":
      case "first-part item": {
        // The item ID and (with ZDR) the encrypted content arrive on the first part.
        const itemId = `rs_${block.n}`;
        if (index === 0) {
          const openai = { itemId, reasoningEncryptedContent: `enc-${block.n}` };
          return { type: "reasoning", text, providerOptions: { openai } };
        }
        return block.kind === "item"
          ? { type: "reasoning", text, providerOptions: { openai: { itemId } } }
          : { type: "reasoning", text };
      }
    }
  });
}

function partsOf(block: Block): AssistantPart[] {
  switch (block.type) {
    case "text":
      return block.deltas.map((text) => ({ type: "text", text }));
    case "thinking":
      return reasoningParts(block);
    case "call":
      return [
        {
          type: "tool-call",
          toolCallId: block.id,
          toolName: block.tool,
          // A poll's input names its task, so the polls of one run are identical calls.
          input:
            block.tool === "bash"
              ? { cmd: `check t${block.task}` }
              : { task_ids: [`t${block.task}`] },
        },
      ];
  }
}

function resultOutput(result: ToolResult) {
  if (result.output === "text") return { type: "text" as const, value: `out-${result.id}` };
  const outputs = result.output === "progress" ? PROGRESS_OUTPUTS : NO_PROGRESS_OUTPUTS;
  return outputs[result.form % outputs.length](`t${result.task}`);
}

function modelMessageOf(row: Row): ModelMessage {
  switch (row.role) {
    case "user":
      return {
        role: "user",
        content: row.asString
          ? row.parts.map((part) => (part.type === "text" ? part.text : "")).join("")
          : row.parts.map((part) =>
              part.type === "text"
                ? { type: "text" as const, text: part.text }
                : { type: "file" as const, data: PNG, mediaType: "image/png" }
            ),
      };
    case "assistant":
      return {
        role: "assistant",
        content: row.asString
          ? row.blocks.flatMap((block) => (block.type === "text" ? block.deltas : [])).join("")
          : row.blocks.flatMap(partsOf),
      };
    case "tool":
      return {
        role: "tool",
        content: row.results.map((result) => ({
          type: "tool-result" as const,
          toolCallId: result.id,
          toolName: result.tool,
          output: resultOutput(result),
        })),
      };
  }
}

/** The stage's input, built fresh for each call so no run sees another's objects. */
const inputOf = (plan: Plan): ModelMessage[] => plan.rows.map(modelMessageOf);

// ---------------------------------------------------------------------------------------------
// The model: the rows the stage must send, from the plan alone.
// ---------------------------------------------------------------------------------------------

/** A block the stage keeps: a text block's joined text, a replayable thinking block, a call. */
type KeptBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; block: ThinkingBlock }
  | { type: "call"; id: string };
/** A row of the stage's output, as the wire reads it. */
type KeptRow =
  | { role: "user"; parts: readonly UserPart[] }
  | { role: "assistant"; blocks: readonly KeptBlock[] }
  | { role: "tool"; results: readonly string[] };

interface Expected {
  /** The rows the stage must send, with every poll of a run still in them. */
  rows: readonly KeptRow[];
  /** The calls of the polls that leave the request, each with its result: every poll of a run but its last. */
  leaving: readonly string[];
  /** The history's replayable thinking blocks, in order, as the wire carries them. */
  thinking: readonly WireBlock[];
  /** The stage's input, as the driver built it. */
  input: string;
}

const callIdsOf = (row: Row | undefined): string[] =>
  row?.role === "assistant"
    ? row.blocks.flatMap((block) => (block.type === "call" ? [block.id] : []))
    : [];

/**
 * Answered in place: a call whose result is in the tool message right after its step, and a result
 * that answers a call of the step right before it (handle-tool-calls: "Tool result blocks must
 * immediately follow their corresponding tool use blocks"; decision P-DQ3 A: by position).
 */
function answeredInPlace(rows: readonly Row[]): ReadonlySet<string> {
  const answered = new Set<string>();
  rows.forEach((row, index) => {
    if (row.role !== "tool") return;
    const calls = callIdsOf(rows[index - 1]);
    for (const result of row.results) if (calls.includes(result.id)) answered.add(result.id);
  });
  return answered;
}

/**
 * Whether the stage keeps a thinking block: every OpenAI item, every part for other providers
 * (no reasoning handling, P-DQ4's limit); signed and redacted Anthropic blocks unless stripping.
 */
function replayable(block: ThinkingBlock, config: Config): boolean {
  if (isOpenAI(config) || config === OTHER) return true;
  if (config === "anthropic strip") return false;
  return block.kind === "signed" || block.kind === "redacted";
}

/** A row as the stage sends it, or undefined when the stage leaves it out. */
function keptRow(
  row: Row,
  index: number,
  plan: Plan,
  answered: ReadonlySet<string>
): KeptRow | undefined {
  switch (row.role) {
    case "user":
      // An empty message leaves: the API rejects one.
      return row.parts.length === 0 ? undefined : { role: "user", parts: row.parts };
    case "tool": {
      const calls = callIdsOf(plan.rows[index - 1]);
      const results = row.results.flatMap((result) =>
        calls.includes(result.id) ? [result.id] : []
      );
      return results.length === 0 ? undefined : { role: "tool", results };
    }
    case "assistant": {
      const blocks = row.blocks.flatMap((block): KeptBlock[] => {
        switch (block.type) {
          case "text": {
            const text = block.deltas.join("");
            return text.trim().length === 0 ? [] : [{ type: "text", text }];
          }
          case "thinking":
            return replayable(block, plan.config) ? [{ type: "thinking", block }] : [];
          case "call":
            return answered.has(block.id) ? [{ type: "call", id: block.id }] : [];
        }
      });
      if (blocks.length === 0) return undefined;
      // Decision P-DQ4 A: no reasoning-only assistant message for OpenAI and Anthropic without
      // thinking; with thinking on, the signed blocks stay, and other providers keep the message.
      const reasoningOnly = blocks.every((block) => block.type === "thinking");
      return reasoningOnly && !THINKING_ON.has(plan.config) && plan.config !== OTHER
        ? undefined
        : { role: "assistant", blocks };
    }
  }
}

/**
 * The open turn's first assistant row: the row after the last run of user and tool rows that holds
 * no tool result, or -1 when the request ends with such a run. A tool result continues its turn
 * ("A tool-use loop is one assistant turn"), and a new user message starts the next one: thinking
 * may be toggled between turns, so a finished turn need not start with thinking.
 */
function openTurnStart(rows: readonly KeptRow[]): number {
  let start = 0;
  for (let index = 0; index < rows.length; ) {
    if (rows[index].role === "assistant") {
      index++;
      continue;
    }
    let end = index;
    let joinsTurn = false;
    for (; end < rows.length && rows[end].role !== "assistant"; end++) {
      joinsTurn ||= rows[end].role === "tool";
    }
    if (!joinsTurn) start = end;
    index = end;
  }
  return start < rows.length ? start : -1;
}

/**
 * Manual thinking: "the final assistant turn of a thinking-enabled request must start with a
 * thinking block", so its first message has its thinking blocks moved to its front, their order
 * kept (decision P-DQ2 A: manual mode only, the open turn's first message only).
 */
function startOpenTurnWithThinking(rows: readonly KeptRow[]): readonly KeptRow[] {
  const start = openTurnStart(rows);
  const first = rows[start];
  if (first?.role !== "assistant" || first.blocks[0]?.type === "thinking") return rows;
  const thinking = first.blocks.filter((block) => block.type === "thinking");
  const others = first.blocks.filter((block) => block.type !== "thinking");
  if (thinking.length === 0) return rows;
  return rows.map((row, index) =>
    index === start ? { role: "assistant", blocks: [...thinking, ...others] } : row
  );
}

/**
 * The history's no-progress `task_await` calls, each with the task its input names: the calls
 * answered by a result that shows no progress.
 */
function noProgressCalls(plan: Plan): ReadonlyMap<string, number> {
  return new Map(
    plan.rows.flatMap((row) =>
      row.role === "tool"
        ? row.results.flatMap((result): [string, number][] =>
            result.tool === "task_await" && result.output === "no progress"
              ? [[result.id, result.task]]
              : []
          )
        : []
    )
  );
}

/**
 * The poll runs: a poll is an assistant row of the request that holds only a no-progress
 * `task_await` call, with its tool row right after it, and a run is polls of one task next to each
 * other in the request, whatever the stage removed between them in the history. Each run keeps only
 * its last poll and its result (decision PT-L7). Returns the calls of the polls that leave.
 */
function leavingPolls(rows: readonly KeptRow[], calls: ReadonlyMap<string, number>): string[] {
  const pollAt = (index: number) => {
    const row = rows[index];
    if (row?.role !== "assistant" || row.blocks.length !== 1) return undefined;
    const [block] = row.blocks;
    return block.type === "call" && calls.has(block.id)
      ? { id: block.id, task: calls.get(block.id) }
      : undefined;
  };
  return rows.flatMap((_, index) => {
    const poll = pollAt(index);
    return poll !== undefined && pollAt(index + 2)?.task === poll.task ? [poll.id] : [];
  });
}

/** `rows` without the poll pairs whose call is in `leaving`. */
const withoutPolls = (rows: readonly KeptRow[], leaving: ReadonlySet<string>): KeptRow[] =>
  rows.filter(
    (row) =>
      !(
        row.role === "assistant" && row.blocks.some((b) => b.type === "call" && leaving.has(b.id))
      ) && !(row.role === "tool" && row.results.some((id) => leaving.has(id)))
  );

function wireThinking(block: ThinkingBlock): WireBlock {
  return block.kind === "redacted"
    ? { type: "redacted_thinking", data: `RD-${block.n}` }
    : { type: "thinking", thinking: block.deltas.join(""), signature: `SIG-${block.n}` };
}

/** Each plan row as the stage sends it, undefined where it leaves the request. */
function keptRows(plan: Plan): (KeptRow | undefined)[] {
  const answered = answeredInPlace(plan.rows);
  return plan.rows.map((row, index) => keptRow(row, index, plan, answered));
}

/**
 * The rows the stage sends, before poll runs lose their polls and manual thinking moves a block.
 * User rows that meet stay apart (decision D8 A): the SDK renders them as blocks of one message
 * (Anthropic) or as separate input items (OpenAI).
 */
function sentRows(plan: Plan): { rows: KeptRow[]; leaving: string[] } {
  const kept = keptRows(plan).filter((row): row is KeptRow => row !== undefined);
  return { rows: kept, leaving: leavingPolls(kept, noProgressCalls(plan)) };
}

function model(plan: Plan): Expected {
  const { rows: sent, leaving } = sentRows(plan);
  const thinking = plan.rows.flatMap((row) =>
    row.role === "assistant"
      ? row.blocks.flatMap((block) =>
          block.type === "thinking" && replayable(block, plan.config) ? [wireThinking(block)] : []
        )
      : []
  );
  return {
    rows: plan.config === "anthropic manual" ? startOpenTurnWithThinking(sent) : sent,
    leaving,
    thinking,
    input: JSON.stringify(inputOf(plan)),
  };
}

/**
 * Other providers' user messages, each as its texts and files: user rows that meet merge into one,
 * every part of each in order, and where one ends in text and the next starts with text the two
 * texts join with "\n" (decision P-DQ6 B, which D8's limit keeps for these providers).
 */
function otherUserMessages(rows: readonly KeptRow[]): UserPart[][] {
  const messages: UserPart[][] = [];
  rows.forEach((row, index) => {
    if (row.role !== "user") return;
    const last = rows[index - 1]?.role === "user" ? messages.at(-1) : undefined;
    if (last === undefined) {
      messages.push([...row.parts]);
      return;
    }
    const before = last.at(-1);
    const [after, ...rest] = row.parts;
    if (before?.type === "text" && after?.type === "text") {
      last[last.length - 1] = { type: "text", text: `${before.text}\n${after.text}` };
      last.push(...rest);
    } else {
      last.push(...row.parts);
    }
  });
  return messages;
}

// ---------------------------------------------------------------------------------------------
// The wire: the request body's messages (Anthropic) or input items (OpenAI), each block reduced to
// what the laws read, and the model's rows rendered the way the SDK sends them.
// ---------------------------------------------------------------------------------------------

type WireBlock =
  | { type: "text"; text: string }
  | { type: "image" }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string }
  | { type: "tool_result"; id: string }
  | { type: "other"; kind: string };
interface WireMessage {
  role: string;
  content: readonly WireBlock[];
}
/** An OpenAI input item: a user message, an assistant text, a reasoning item, a call or its output. */
type WireItem =
  | { type: "user"; content: readonly WireBlock[] }
  | { type: "assistant"; text: string }
  | { type: "reasoning"; id: string; encrypted?: string; summary?: readonly string[] }
  | { type: "call"; id: string }
  | { type: "output"; id: string }
  | { type: "other"; kind: string };

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
const text = (value: unknown): string => {
  const found = field(value, "text");
  return typeof found === "string" ? found : JSON.stringify(found);
};
const id = (value: unknown, key: string): string => String(field(value, key));

function anthropicBlock(block: unknown): WireBlock {
  switch (field(block, "type")) {
    case "text":
      return { type: "text", text: text(block) };
    case "image":
      return { type: "image" };
    case "thinking":
      return {
        type: "thinking",
        thinking: id(block, "thinking"),
        signature: id(block, "signature"),
      };
    case "redacted_thinking":
      return { type: "redacted_thinking", data: id(block, "data") };
    case "tool_use":
      return { type: "tool_use", id: id(block, "id") };
    case "tool_result":
      return { type: "tool_result", id: id(block, "tool_use_id") };
    default:
      return { type: "other", kind: String(field(block, "type")) };
  }
}

function anthropicMessages(wire: unknown): WireMessage[] {
  return (Array.isArray(wire) ? wire : []).map((message) => {
    const content = field(message, "content");
    return {
      role: String(field(message, "role")),
      content:
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : (Array.isArray(content) ? content : []).map(anthropicBlock),
    };
  });
}

function openaiItems(wire: unknown): WireItem[] {
  return (Array.isArray(wire) ? wire : []).map((item): WireItem => {
    const content = field(item, "content");
    switch (field(item, "role") ?? field(item, "type")) {
      case "user":
        return {
          type: "user",
          content: (Array.isArray(content) ? content : []).map(
            (part): WireBlock =>
              field(part, "type") === "input_text"
                ? { type: "text", text: text(part) }
                : field(part, "type") === "input_image"
                  ? { type: "image" }
                  : { type: "other", kind: String(field(part, "type")) }
          ),
        };
      case "assistant":
        return {
          type: "assistant",
          text:
            typeof content === "string"
              ? content
              : (Array.isArray(content) ? content : []).map(text).join(""),
        };
      case "item_reference":
        return { type: "reasoning", id: id(item, "id") };
      case "reasoning": {
        const summary = field(item, "summary");
        return {
          type: "reasoning",
          id: id(item, "id"),
          encrypted: String(field(item, "encrypted_content")),
          summary: (Array.isArray(summary) ? summary : []).map(text),
        };
      }
      case "function_call":
        return { type: "call", id: id(item, "call_id") };
      case "function_call_output":
        return { type: "output", id: id(item, "call_id") };
      default:
        return { type: "other", kind: String(field(item, "role") ?? field(item, "type")) };
    }
  });
}

const userBlock = (part: UserPart): WireBlock =>
  part.type === "text" ? { type: "text", text: part.text } : { type: "image" };

/**
 * The model's rows as the Anthropic SDK sends them (convert-to-anthropic-prompt.ts, observed):
 * consecutive messages of one wire role grouped into one (a tool message is a user message of
 * tool_result blocks), and the final assistant text trimmed ("Anthropic does not allow trailing
 * whitespace in pre-filled assistant responses"). The generated responses put text before every
 * call of its run, so the SDK's move of tool_use blocks to the end of a run changes nothing here.
 */
function anthropicWireOf(rows: readonly KeptRow[]): WireMessage[] {
  const messages: { role: string; content: WireBlock[] }[] = [];
  for (const row of rows) {
    const role = row.role === "assistant" ? "assistant" : "user";
    const blocks: WireBlock[] =
      row.role === "user"
        ? row.parts.map(userBlock)
        : row.role === "tool"
          ? row.results.map((result) => ({ type: "tool_result", id: result }))
          : row.blocks.map((block) =>
              block.type === "text"
                ? { type: "text", text: block.text }
                : block.type === "call"
                  ? { type: "tool_use", id: block.id }
                  : wireThinking(block.block)
            );
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  const final = messages.at(-1);
  const finalBlock = final?.content.at(-1);
  if (final?.role === "assistant" && finalBlock?.type === "text") {
    final.content[final.content.length - 1] = { type: "text", text: finalBlock.text.trim() };
  }
  return messages;
}

/**
 * The model's rows as the OpenAI Responses SDK sends them: one item per block, result and user
 * message. A reasoning block is a reference to its stored item, or with ZDR the item itself: its
 * encrypted content and its text as one summary (convert-to-openai-responses-input.ts, observed).
 */
function openaiWireOf(rows: readonly KeptRow[], config: Config): WireItem[] {
  return rows.flatMap((row): WireItem[] => {
    switch (row.role) {
      case "user":
        return [{ type: "user", content: row.parts.map(userBlock) }];
      case "tool":
        return row.results.map((result) => ({ type: "output", id: result }));
      case "assistant":
        return row.blocks.map((block) =>
          block.type === "text"
            ? { type: "assistant", text: block.text }
            : block.type === "call"
              ? { type: "call", id: block.id }
              : {
                  type: "reasoning",
                  id: `rs_${block.block.n}`,
                  ...(config === "openai zdr" && {
                    encrypted: `enc-${block.block.n}`,
                    summary: [block.block.deltas.join("")],
                  }),
                }
        );
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The driver and the parts every check shares.
// ---------------------------------------------------------------------------------------------

const INPUT = "input after the call";
const STAGE = "stage";
const WIRE = "wire";
const STAGE_USER = "stage user messages";

async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
  run: (messages: ModelMessage[], config: Config) => ModelMessage[] = stage
) {
  const input = inputOf(plan);
  let output: unknown;
  try {
    output = run(input, plan.config);
  } catch (error) {
    observe(INPUT, JSON.stringify(input));
    observe(STAGE, thrown(error));
    return;
  }
  observe(INPUT, JSON.stringify(input));
  // A stage that returns no list breaks its signature: record it as the stage's failure.
  if (!Array.isArray(output)) {
    observe(STAGE, thrown(new TypeError(`the stage returned ${typeof output}, not messages`)));
    return;
  }
  // Array.from reads a hole as undefined: a sparse list is no observation data.
  observe(STAGE, { returned: Array.from(output, shapeOf) });
  // No SDK here builds an other provider's request: its law reads the stage's user messages.
  if (plan.config === OTHER) {
    observe(STAGE_USER, stageUserMessages(Array.from(output)));
    return;
  }
  observe(WIRE, await wireOf(output as ModelMessage[], plan.config));
}

/**
 * The user messages of the stage's output, each as its texts and files (string content is one
 * text); a part of another type is recorded by its type.
 */
function stageUserMessages(messages: readonly unknown[]): unknown[][] {
  return messages.flatMap((message) => {
    if (field(message, "role") !== "user") return [];
    const content = field(message, "content");
    if (typeof content === "string") return [[{ type: "text", text: content }]];
    if (!Array.isArray(content)) return [[{ type: `${typeof content} content` }]];
    return [
      Array.from(content, (part: unknown) => {
        const type = field(part, "type");
        return type === "text" ? { type, text: text(part) } : { type: String(type) };
      }),
    ];
  });
}

/**
 * A message of the stage's output as "assistant text merges" reads it: its role and its parts'
 * types, or "string" for string content. The SDK sends consecutive assistant messages as one
 * (convert-to-anthropic-prompt.ts: it "combines multiple assistant messages in this block into a
 * single message"), so only the stage's output shows where one message ends.
 */
interface StageMessage {
  role: string;
  parts: "string" | readonly string[];
}
function shapeOf(message: unknown): StageMessage {
  const content = field(message, "content");
  return {
    role: String(field(message, "role")),
    parts:
      typeof content === "string"
        ? "string"
        : Array.isArray(content)
          ? Array.from(content, (part) => String(field(part, "type")))
          : [`${typeof content} content`],
  };
}

const observed = (observations: readonly Observation[], checkpoint: string): unknown =>
  observations.find((observation) => observation.checkpoint === checkpoint)?.value;

/** The wire, or "no throw"'s verdict when the stage or the SDK threw. */
function wireOrThrew(
  observations: readonly Observation[]
): { wire: unknown } | { verdict: Verdict } {
  const staged = observed(observations, STAGE) as Outcome<StageMessage[]> | undefined;
  if (staged === undefined)
    return { verdict: violation(STAGE, "the driver recorded no stage call", "no throw") };
  if ("threw" in staged)
    return { verdict: violation(STAGE, `the stage threw ${staged.threw}`, "no throw") };
  const wire = observed(observations, WIRE) as Outcome<unknown> | undefined;
  if (wire === undefined)
    return { verdict: violation(WIRE, "the driver recorded no request", "no throw") };
  if ("threw" in wire) {
    return {
      verdict: violation(WIRE, `the SDK refused the stage's output: ${wire.threw}`, "no throw"),
    };
  }
  return { wire: wire.returned };
}

/**
 * The model's rows minus the leaving polls the wire left out: which polls of a run leave is the
 * poll law's to judge, so the other laws accept each of them sent or left out, whole.
 */
function rowsFor(plan: Plan, expected: Expected, wire: unknown): readonly KeptRow[] {
  const sent = new Set(wireCalls(plan, wire));
  return withoutPolls(expected.rows, new Set(expected.leaving.filter((poll) => !sent.has(poll))));
}

/** The wire's calls, in order: tool_use blocks (Anthropic) or function_call items (OpenAI). */
function wireCalls(plan: Plan, wire: unknown): string[] {
  return isOpenAI(plan.config)
    ? openaiItems(wire).flatMap((item) => (item.type === "call" ? [item.id] : []))
    : anthropicMessages(wire).flatMap((message) =>
        message.content.flatMap((block) => (block.type === "tool_use" ? [block.id] : []))
      );
}

// ---------------------------------------------------------------------------------------------
// The checks, one per law.
// ---------------------------------------------------------------------------------------------

/** "no throw": the stage returned and the SDK built the request. */
function checkNoThrow(observations: readonly Observation[]): Verdict {
  const result = wireOrThrew(observations);
  return "verdict" in result ? result.verdict : pass;
}

/** "tool calls answered in place": the wire's pairing rules, then the calls that must reach it. */
function checkToolCalls(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  const law = "tool calls answered in place";
  const broken = isOpenAI(plan.config) ? openaiPairing(result.wire) : anthropicPairing(result.wire);
  if (broken !== undefined) return violation(WIRE, broken, law);
  const owed = rowsFor(plan, expected, result.wire).flatMap((row) =>
    row.role === "assistant"
      ? row.blocks.flatMap((block) => (block.type === "call" ? [block.id] : []))
      : []
  );
  return (
    differs(
      WIRE,
      law,
      wireCalls(plan, result.wire),
      owed,
      "the calls on the wire are not the calls answered in place"
    ) ?? pass
  );
}

/**
 * Anthropic (handle-tool-calls): each tool_use is answered by a tool_result in the next message,
 * each tool_result answers a tool_use of the message before it, and tool_result blocks come first.
 */
function anthropicPairing(wire: unknown): string | undefined {
  const messages = anthropicMessages(wire);
  for (const [index, message] of messages.entries()) {
    const ids = (blocks: readonly WireBlock[] | undefined, type: "tool_use" | "tool_result") =>
      (blocks ?? []).flatMap((block) => (block.type === type ? [block.id] : []));
    if (message.role === "assistant") {
      const next = messages[index + 1];
      const results = next?.role === "user" ? ids(next.content, "tool_result") : [];
      const unanswered = ids(message.content, "tool_use").find((use) => !results.includes(use));
      if (unanswered !== undefined)
        return `message ${index}: tool_use ${unanswered} has no tool_result in the next message`;
      continue;
    }
    const previous = messages[index - 1];
    const uses = previous?.role === "assistant" ? ids(previous.content, "tool_use") : [];
    const orphan = ids(message.content, "tool_result").find((result) => !uses.includes(result));
    if (orphan !== undefined)
      return `message ${index}: tool_result ${orphan} answers no tool_use of the message before it`;
    const firstOther = message.content.findIndex((block) => block.type !== "tool_result");
    if (
      firstOther >= 0 &&
      message.content.slice(firstOther).some((block) => block.type === "tool_result")
    ) {
      return `message ${index}: a tool_result comes after another block`;
    }
  }
  return undefined;
}

/** OpenAI (function calling): each function_call has its output, and each output names an earlier call. */
function openaiPairing(wire: unknown): string | undefined {
  const items = openaiItems(wire);
  const calls: string[] = [];
  for (const item of items) {
    if (item.type === "call") calls.push(item.id);
    if (item.type === "output" && !calls.includes(item.id))
      return `function_call_output ${item.id} names no earlier call`;
  }
  const outputs = new Set(items.flatMap((item) => (item.type === "output" ? [item.id] : [])));
  const unanswered = calls.find((call) => !outputs.has(call));
  return unanswered === undefined ? undefined : `function_call ${unanswered} has no output`;
}

/**
 * "no empty block": no message without content and no empty text block; no whitespace-only
 * assistant text. The final assistant message is excepted, and user text is kept as written.
 */
function checkNoEmptyBlock(plan: Plan, observations: readonly Observation[]): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  const law = "no empty block";
  if (isOpenAI(plan.config)) {
    const items = openaiItems(result.wire);
    for (const [index, item] of items.entries()) {
      if (item.type === "user" && item.content.length === 0)
        return violation(WIRE, `item ${index}: an empty user message`, law);
      if (
        item.type === "user" &&
        item.content.some((block) => block.type === "text" && block.text.length === 0)
      ) {
        return violation(WIRE, `item ${index}: an empty user text`, law);
      }
      if (
        item.type === "assistant" &&
        item.text.trim().length === 0 &&
        index !== items.length - 1
      ) {
        return violation(WIRE, `item ${index}: an assistant text of only whitespace`, law);
      }
    }
    return pass;
  }
  const messages = anthropicMessages(result.wire);
  for (const [index, message] of messages.entries()) {
    const final = index === messages.length - 1 && message.role === "assistant";
    if (message.content.length === 0 && !final)
      return violation(WIRE, `message ${index}: no content`, law);
    for (const block of message.content) {
      if (block.type !== "text") continue;
      if (block.text.length === 0)
        return violation(WIRE, `message ${index}: an empty text block`, law);
      if (message.role === "assistant" && block.text.trim().length === 0) {
        return violation(WIRE, `message ${index}: a text block of only whitespace`, law);
      }
    }
  }
  return pass;
}

const isUserContent = (block: WireBlock) => block.type === "text" || block.type === "image";

/** The user texts and files of each user message, in order; tool-result-only messages left out. */
function anthropicUserContent(messages: readonly WireMessage[]): WireBlock[][] {
  return messages.flatMap((message) => {
    const content = message.role === "user" ? message.content.filter(isUserContent) : [];
    return content.length === 0 ? [] : [content];
  });
}

/** The user texts and files of each user input item, in order. */
function openaiUserContent(items: readonly WireItem[]): WireBlock[][] {
  return items.flatMap((item) =>
    item.type === "user" ? [item.content.filter(isUserContent)] : []
  );
}

/**
 * "user text stays": the user texts and files of the model's rows, whole and in order, in the
 * messages (Anthropic) or input items (OpenAI) the SDK renders the rows as.
 */
function checkUserText(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  const rows = rowsFor(plan, expected, result.wire);
  const [sent, owed] = isOpenAI(plan.config)
    ? [
        openaiUserContent(openaiItems(result.wire)),
        openaiUserContent(openaiWireOf(rows, plan.config)),
      ]
    : [
        anthropicUserContent(anthropicMessages(result.wire)),
        anthropicUserContent(anthropicWireOf(rows)),
      ];
  return (
    differs(
      WIRE,
      "user text stays",
      sent,
      owed,
      "the user texts on the wire differ, or a message holds other user rows"
    ) ?? pass
  );
}

const OTHER_LAW = "other providers merge user messages that meet";

/**
 * "other providers merge user messages that meet": the stage's user messages for an other
 * provider, against the model's rows merged where they meet.
 */
function checkOtherUserMessages(observations: readonly Observation[], expected: Expected): Verdict {
  const staged = observed(observations, STAGE) as Outcome<StageMessage[]> | undefined;
  if (staged === undefined) return violation(STAGE, "the driver recorded no stage call", OTHER_LAW);
  if ("threw" in staged) return violation(STAGE, `the stage threw ${staged.threw}`, OTHER_LAW);
  return (
    differs(
      STAGE_USER,
      OTHER_LAW,
      observed(observations, STAGE_USER),
      otherUserMessages(expected.rows),
      'the stage\'s user messages differ: messages that meet stay apart, or a text joins another without "\\n"'
    ) ?? pass
  );
}

/** "thinking goes back unchanged": with Anthropic thinking on, the wire's thinking blocks. */
function checkThinking(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  if (!THINKING_ON.has(plan.config)) return pass;
  const sent = anthropicMessages(result.wire).flatMap((message) =>
    message.content.filter(
      (block) => block.type === "thinking" || block.type === "redacted_thinking"
    )
  );
  return (
    differs(
      WIRE,
      "thinking goes back unchanged",
      sent,
      expected.thinking,
      "the thinking blocks on the wire differ"
    ) ?? pass
  );
}

/**
 * The assistant content and the tool results of each wire message, in order, user messages
 * without a tool result left out: what "one response, one message" compares.
 */
type StepEntry =
  | { role: "assistant"; content: readonly WireBlock[] }
  | { role: "results"; ids: readonly string[] };
function anthropicSteps(messages: readonly WireMessage[]): StepEntry[] {
  return messages.flatMap((message): StepEntry[] => {
    if (message.role === "assistant") return [{ role: "assistant", content: message.content }];
    const ids = message.content.flatMap((block) =>
      block.type === "tool_result" ? [block.id] : []
    );
    return ids.length === 0 ? [] : [{ role: "results", ids }];
  });
}

/** "one response, one message": each step's assistant message and its results, as owed. */
function checkOneMessage(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  const law = "one response, one message";
  const rows = rowsFor(plan, expected, result.wire);
  if (isOpenAI(plan.config)) {
    const steps = (items: readonly WireItem[]) => items.filter((item) => item.type !== "user");
    return (
      differs(
        WIRE,
        law,
        steps(openaiItems(result.wire)),
        steps(openaiWireOf(rows, plan.config)),
        "the responses on the wire differ"
      ) ?? pass
    );
  }
  return (
    differs(
      WIRE,
      law,
      anthropicSteps(anthropicMessages(result.wire)),
      anthropicSteps(anthropicWireOf(rows)),
      "the responses on the wire differ"
    ) ?? pass
  );
}

/** A `task_await` call or result of the wire, by its call ID. */
interface PollEntry {
  kind: "call" | "result";
  id: string;
}

/** The wire's entries of the calls in `polls`, in order: tool_use and tool_result blocks, or call and output items. */
function wirePolls(plan: Plan, wire: unknown, polls: ReadonlySet<string>): PollEntry[] {
  const entries: PollEntry[] = isOpenAI(plan.config)
    ? openaiItems(wire).flatMap((item) =>
        item.type === "call" || item.type === "output"
          ? [{ kind: item.type === "call" ? "call" : "result", id: item.id }]
          : []
      )
    : anthropicMessages(wire).flatMap((message) =>
        message.content.flatMap((block) =>
          block.type === "tool_use" || block.type === "tool_result"
            ? [{ kind: block.type === "tool_use" ? "call" : "result", id: block.id }]
            : []
        )
      );
  return entries.filter((entry) => polls.has(entry.id));
}

/** "a poll run keeps its last poll": the wire's `task_await` calls and results are the model's. */
function checkPolls(plan: Plan, observations: readonly Observation[], expected: Expected): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  const polls = new Set(
    plan.rows.flatMap((row) =>
      row.role === "assistant"
        ? row.blocks.flatMap((block) =>
            block.type === "call" && block.tool === "task_await" ? [block.id] : []
          )
        : []
    )
  );
  const owed = withoutPolls(expected.rows, new Set(expected.leaving)).flatMap((row): PollEntry[] =>
    row.role === "assistant"
      ? row.blocks.flatMap((block): PollEntry[] =>
          block.type === "call" && polls.has(block.id) ? [{ kind: "call", id: block.id }] : []
        )
      : row.role === "tool"
        ? row.results.flatMap((id): PollEntry[] => (polls.has(id) ? [{ kind: "result", id }] : []))
        : []
  );
  return (
    differs(
      WIRE,
      "a poll run keeps its last poll",
      wirePolls(plan, result.wire, polls),
      owed,
      "the task_await calls and results on the wire differ"
    ) ?? pass
  );
}

/**
 * "assistant text merges": with Anthropic, no text-only assistant message (string content, or
 * only text parts) comes right after an assistant message without a tool call, in the stage's
 * output.
 */
function checkAssistantText(plan: Plan, observations: readonly Observation[]): Verdict {
  const result = wireOrThrew(observations);
  if ("verdict" in result) return result.verdict;
  if (isOpenAI(plan.config)) return pass;
  const staged = observed(observations, STAGE) as { returned: StageMessage[] };
  const textOnly = (message: StageMessage) =>
    message.parts === "string" || message.parts.every((part) => part === "text");
  const index = staged.returned.findIndex((message, at) => {
    const before = staged.returned[at - 1];
    return (
      message.role === "assistant" &&
      before?.role === "assistant" &&
      !before.parts.includes("tool-call") &&
      textOnly(message)
    );
  });
  return index < 0
    ? pass
    : violation(
        STAGE,
        `message ${index}: a text-only assistant message after an assistant message without a tool call`,
        "assistant text merges"
      );
}

/** "input stays as given": the stage's input after the call is the input the driver built. */
function checkInput(observations: readonly Observation[], expected: Expected): Verdict {
  return (
    differs(
      INPUT,
      "input stays as given",
      observed(observations, INPUT),
      expected.input,
      "the stage changed its input"
    ) ?? pass
  );
}

// ---------------------------------------------------------------------------------------------
// Reach: the states the laws need, each entered by a constructed history.
// ---------------------------------------------------------------------------------------------

const ALL_STATES = [
  "a step with calls",
  "a thinking block between a step's calls",
  "text before a step's thinking",
  "an open turn that starts with text",
  "a thinking block streamed in parts",
  "a redacted thinking block",
  "an interrupted step before [CONTINUE]",
  "a run of no-progress task_await polls",
  "a poll run across a removed row or part",
  "a pair shaped like a poll before a poll",
  "an assistant row right after one without a call",
  "a request that opens with an assistant row",
  "three user messages next to a file",
  "a lost tool message",
  "a lost result",
  "an orphan result",
  "a result in a later tool message",
  "a repeated result",
  "an empty row",
  "string content",
] as const;
type State = (typeof ALL_STATES)[number];

const isThinking = (block: Block): block is ThinkingBlock => block.type === "thinking";

function reached(plan: Plan, expected: Expected): State[] {
  const states = new Set<State>(plan.marks);
  plan.rows.forEach((row, index) => {
    if (row.role !== "tool" && row.asString) states.add("string content");
    const three = [0, 1, 2].map((offset) => plan.rows[index + offset]);
    if (
      three.every((r) => r?.role === "user") &&
      three.some((r) => r?.role === "user" && r.parts.some((part) => part.type === "file"))
    ) {
      states.add("three user messages next to a file");
    }
    if (row.role !== "assistant") return;
    const firstCall = row.blocks.findIndex((block) => block.type === "call");
    if (firstCall >= 0) states.add("a step with calls");
    if (firstCall >= 0 && row.blocks.slice(firstCall).some(isThinking)) {
      states.add("a thinking block between a step's calls");
    }
    if (row.blocks[0]?.type === "text" && firstCall >= 0 && row.blocks.some(isThinking)) {
      states.add("text before a step's thinking");
    }
    for (const block of row.blocks.filter(isThinking)) {
      if (block.kind === "signed" && block.deltas.length > 1)
        states.add("a thinking block streamed in parts");
      if (block.kind === "redacted") states.add("a redacted thinking block");
    }
  });
  for (const state of pollStates(plan, expected)) states.add(state);
  const sent = sentRows(plan).rows;
  const first = sent[openTurnStart(sent)];
  if (
    THINKING_ON.has(plan.config) &&
    first?.role === "assistant" &&
    first.blocks[0]?.type === "text" &&
    first.blocks.some((block) => block.type === "thinking")
  ) {
    states.add("an open turn that starts with text");
  }
  if (!isOpenAI(plan.config)) {
    if (sent[0]?.role === "assistant") states.add("a request that opens with an assistant row");
    const afterStep = sent.some((row, index) => {
      const before = sent[index - 1];
      return (
        row.role === "assistant" &&
        before?.role === "assistant" &&
        !before.blocks.some((block) => block.type === "call")
      );
    });
    if (afterStep) states.add("an assistant row right after one without a call");
  }
  return [...states];
}

/**
 * The poll states: a run that loses a poll, one whose polls meet only once the stage removed a
 * row or a part, and a pair shaped like a poll that is none (it reports progress, holds more than
 * its call, or calls another tool) right before a poll of its task.
 */
function pollStates(plan: Plan, expected: Expected): State[] {
  const polled = new Map(
    plan.rows.flatMap((row) =>
      row.role === "tool"
        ? row.results.flatMap((result) =>
            result.output === "text" ? [] : [[result.id, result] as const]
          )
        : []
    )
  );
  const pollCall = (row: Row | undefined) =>
    row?.role === "assistant"
      ? row.blocks.find(
          (block): block is CallBlock => block.type === "call" && polled.has(block.id)
        )
      : undefined;
  const leaving = new Set(expected.leaving);
  const states = new Set<State>();
  if (leaving.size > 0) states.add("a run of no-progress task_await polls");
  plan.rows.forEach((row, index) => {
    const call = pollCall(row);
    if (row.role !== "assistant" || call === undefined) return;
    const result = polled.get(call.id);
    const next = pollCall(plan.rows[index + 2]);
    if (leaving.has(call.id) && (row.blocks.length > 1 || next === undefined)) {
      states.add("a poll run across a removed row or part");
    }
    const lone =
      row.blocks.length === 1 && result?.tool === "task_await" && result.output === "no progress";
    const twin = next === undefined ? undefined : polled.get(next.id);
    if (
      !lone &&
      !leaving.has(call.id) &&
      twin?.tool === result?.tool &&
      twin?.task === result?.task
    ) {
      states.add("a pair shaped like a poll before a poll");
    }
  });
  return [...states];
}

// ---------------------------------------------------------------------------------------------
// Constructed histories: each boundary shape, built on a generated history and inside its bounds.
// ---------------------------------------------------------------------------------------------

const SIGNED: ThinkingGen = { kind: "signed", deltas: 1 };
const step = (shape: Partial<ResponseGen>): ResponseGen => ({
  kind: "response",
  lead: [],
  text: null,
  calls: [],
  results: "answered",
  media: false,
  ...shape,
});
/** A run of three identical no-progress `task_await` polls, unless `shape` says otherwise. */
const polls = (shape: Partial<PollsGen>): PollsGen => ({
  kind: "polls",
  tool: "task_await",
  task: 0,
  count: 3,
  progressAt: null,
  forms: [0, 1, 2],
  first: "alone",
  ...shape,
});
/** One turn of `rows` after the generated history's first prompt, then a new prompt. */
const oneTurn = (generated: History, rows: RowGen[], history: Partial<History> = {}): History => ({
  config: generated.config,
  turns: [{ prompt: generated.turns[0].prompt, rows }],
  ending: "new prompt",
  opening: "nothing",
  ...history,
});

interface Construction {
  name: string;
  enters: readonly State[];
  build: (generated: History) => History;
}
const CONSTRUCTED: readonly Construction[] = [
  {
    name: "parallel calls with a thinking block before each",
    enters: ["a step with calls", "a thinking block between a step's calls"],
    build: (generated) =>
      oneTurn(generated, [step({ calls: [SIGNED, SIGNED] })], { config: "anthropic adaptive" }),
  },
  ...(["anthropic manual", "anthropic adaptive"] as const).map(
    (config): Construction => ({
      name: `two text-first tool steps in the open turn (${config})`,
      enters: [
        "a step with calls",
        "text before a step's thinking",
        "an open turn that starts with text",
      ],
      build: (generated) =>
        oneTurn(
          generated,
          [step({ text: 0, calls: [SIGNED] }), step({ text: 1, calls: [SIGNED] })],
          { config, ending: "in turn" }
        ),
    })
  ),
  {
    // The media row after the tool result continues the turn.
    name: "a text-first tool step with media, then another step, in the open turn (anthropic manual)",
    enters: [
      "a step with calls",
      "text before a step's thinking",
      "an open turn that starts with text",
    ],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0, calls: [SIGNED], media: true }), step({ text: 1 })], {
        config: "anthropic manual",
        ending: "in turn",
      }),
  },
  {
    name: "a text-first tool step that opens the second turn (anthropic manual)",
    enters: [
      "a step with calls",
      "text before a step's thinking",
      "an open turn that starts with text",
    ],
    build: (generated) => ({
      config: "anthropic manual",
      turns: [
        { prompt: generated.turns[0].prompt, rows: [step({ text: 1 })] },
        {
          prompt: { texts: [5], file: false, asString: false },
          rows: [step({ text: 0, calls: [SIGNED] })],
        },
      ],
      ending: "in turn",
      opening: "nothing",
    }),
  },
  {
    name: "a text-first tool step in a finished turn (anthropic manual)",
    enters: ["a step with calls", "text before a step's thinking"],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0, calls: [SIGNED] }), step({ text: 1 })], {
        config: "anthropic manual",
      }),
  },
  {
    name: "a signed thinking run streamed in three parts",
    enters: ["a thinking block streamed in parts"],
    build: (generated) =>
      oneTurn(generated, [step({ lead: [{ kind: "signed", deltas: 3 }], text: 1 })], {
        config: "anthropic manual",
      }),
  },
  {
    name: "a redacted block beside a signed one",
    enters: [
      "a step with calls",
      "a redacted thinking block",
      "a thinking block streamed in parts",
    ],
    build: (generated) =>
      oneTurn(
        generated,
        [
          step({
            lead: [
              { kind: "redacted", deltas: 1 },
              { kind: "signed", deltas: 2 },
            ],
            text: 0,
            calls: [null],
          }),
        ],
        { config: "anthropic adaptive" }
      ),
  },
  {
    name: "an interrupted reasoning-only step before [CONTINUE]",
    enters: ["an interrupted step before [CONTINUE]"],
    build: (generated) => oneTurn(generated, [{ kind: "interrupted", deltas: 2, text: null }]),
  },
  {
    name: "a run of three no-progress task_await polls",
    enters: ["a step with calls", "a run of no-progress task_await polls"],
    build: (generated) => oneTurn(generated, [step({ text: 0, calls: [null] }), polls({})]),
  },
  {
    name: "a run of three no-progress task_await polls, forms 3, 4 and 0",
    enters: ["a run of no-progress task_await polls"],
    build: (generated) => oneTurn(generated, [polls({ forms: [3, 4, 0] })]),
  },
  ...PROGRESS_OUTPUTS.map(
    (_, form): Construction => ({
      name: `a poll that reports progress (form ${form}) before the same poll`,
      enters: ["a pair shaped like a poll before a poll"],
      build: (generated) =>
        oneTurn(generated, [polls({ count: 2, progressAt: 0, forms: [form, 0, 0] })]),
    })
  ),
  ...(["after a text", "with a second call"] as const).map(
    (first): Construction => ({
      name: `a poll ${first === "after a text" ? "after a text" : "that makes a second call"}, before the same poll`,
      enters: ["a step with calls", "a pair shaped like a poll before a poll"],
      build: (generated) => oneTurn(generated, [polls({ count: 2, first })]),
    })
  ),
  {
    name: "a bash run shaped like a poll run",
    enters: ["a pair shaped like a poll before a poll"],
    build: (generated) => oneTurn(generated, [polls({ tool: "bash" })]),
  },
  ...CONFIGS.map(
    (config): Construction => ({
      // The stage drops the thinking unless OpenAI replays it; then the message holds the call alone.
      name: `unsigned thinking before a poll's call, before the same poll (${config})`,
      enters: isOpenAI(config)
        ? ["a pair shaped like a poll before a poll"]
        : ["a run of no-progress task_await polls", "a poll run across a removed row or part"],
      build: (generated) =>
        oneTurn(generated, [polls({ count: 2, first: "after unsigned thinking" })], { config }),
    })
  ),
  ...(["openai", "anthropic off"] as const).map(
    (config): Construction => ({
      // A reasoning-only step leaves the request (decision P-DQ4 A), so the two polls meet there.
      name: `a reasoning-only step between two polls of one task (${config})`,
      enters: ["a run of no-progress task_await polls", "a poll run across a removed row or part"],
      build: (generated) =>
        oneTurn(generated, [polls({ count: 1 }), step({ lead: [SIGNED] }), polls({ count: 1 })], {
          config,
        }),
    })
  ),
  {
    name: "an empty user row between two polls of one task",
    enters: ["a run of no-progress task_await polls", "a poll run across a removed row or part"],
    build: (generated) =>
      oneTurn(generated, [
        polls({ count: 1 }),
        { kind: "empty row", form: EMPTY_USER_ROW },
        polls({ count: 1 }),
      ]),
  },
  {
    name: "a summary row before the first prompt (anthropic adaptive)",
    enters: ["a request that opens with an assistant row"],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0 })], {
        config: "anthropic adaptive",
        opening: "a summary row",
      }),
  },
  ...(
    [
      ["anthropic off", false],
      ["anthropic strip", true],
      ["anthropic manual", false],
      ["anthropic adaptive", true],
    ] as const
  ).map(
    ([config, asString]): Construction => ({
      name: `a synthetic row${asString ? " of string content" : ""} after a step without calls (${config})`,
      enters: ["an assistant row right after one without a call"],
      build: (generated) =>
        oneTurn(generated, [step({ text: 0 }), { kind: "synthetic", text: 0, asString }], {
          config,
        }),
    })
  ),
  {
    name: "two synthetic rows of string content (anthropic off)",
    enters: ["an assistant row right after one without a call"],
    build: (generated) =>
      oneTurn(
        generated,
        [
          { kind: "synthetic", text: 0, asString: true },
          { kind: "synthetic", text: 1, asString: true },
        ],
        { config: "anthropic off" }
      ),
  },
  {
    name: "a synthetic row after a reasoning-only step (anthropic adaptive)",
    enters: ["an assistant row right after one without a call"],
    build: (generated) =>
      oneTurn(
        generated,
        [step({ lead: [SIGNED] }), { kind: "synthetic", text: 1, asString: false }],
        {
          config: "anthropic adaptive",
        }
      ),
  },
  {
    name: "a tool step right after a step without calls (anthropic off)",
    enters: ["a step with calls", "an assistant row right after one without a call"],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0 }), step({ text: 1, calls: [null] })], {
        config: "anthropic off",
      }),
  },
  {
    name: "three user messages next to a file",
    enters: ["three user messages next to a file"],
    build: () => ({
      config: "anthropic off",
      turns: [{ prompt: { texts: [0, 1, 2], file: true, asString: false }, rows: [] }],
      ending: "new prompt",
      opening: "nothing",
    }),
  },
  {
    name: "a result in a tool message after the next user message",
    enters: ["a step with calls", "a result in a later tool message"],
    build: (generated) => ({
      config: generated.config,
      turns: [
        {
          prompt: generated.turns[0].prompt,
          rows: [step({ calls: [null], results: "misplaced result" })],
        },
        { prompt: { texts: [5], file: false, asString: false }, rows: [step({ calls: [null] })] },
      ],
      ending: "new prompt",
      opening: "nothing",
    }),
  },
  {
    name: "a result repeated in the next tool message",
    enters: ["a step with calls", "a repeated result"],
    build: (generated) =>
      oneTurn(generated, [
        step({ calls: [null], results: "repeated result" }),
        step({ calls: [null] }),
      ]),
  },
  {
    name: "a lost tool message after a thinking call",
    enters: ["a step with calls", "a lost tool message"],
    build: (generated) =>
      oneTurn(generated, [
        step({ text: 0, calls: [SIGNED], results: "lost tool message" }),
        step({ text: 1 }),
      ]),
  },
  {
    // The step loses its call, so the next step's message follows it directly.
    name: "a lost tool message after a thinking call, in the open turn (anthropic manual)",
    enters: ["a step with calls", "a lost tool message", "an open turn that starts with text"],
    build: (generated) =>
      oneTurn(
        generated,
        [step({ text: 0, calls: [SIGNED], results: "lost tool message" }), step({ text: 1 })],
        { config: "anthropic manual", ending: "in turn" }
      ),
  },
  {
    name: "an open turn that starts with thinking and thinks again before its call (anthropic manual)",
    enters: ["a step with calls"],
    build: (generated) =>
      oneTurn(generated, [step({ lead: [SIGNED], text: 0, calls: [SIGNED] })], {
        config: "anthropic manual",
        ending: "in turn",
      }),
  },
  {
    name: "a lost result of two parallel calls",
    enters: ["a step with calls", "a lost result"],
    build: (generated) =>
      oneTurn(generated, [step({ calls: [null, null], results: "lost result" })]),
  },
  {
    name: "an orphan result",
    enters: ["a step with calls", "an orphan result"],
    build: (generated) => oneTurn(generated, [step({ calls: [null], results: "orphan result" })]),
  },
  {
    name: "a tool message of only an orphan result, between two steps",
    enters: ["an orphan result"],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0, results: "orphan result" }), step({ text: 1 })]),
  },
  {
    name: "an empty assistant row between two prompts",
    enters: ["an empty row"],
    build: (generated) => oneTurn(generated, [{ kind: "empty row", form: 1 }]),
  },
  {
    name: "an empty user row between two prompts",
    enters: ["an empty row"],
    build: (generated) => oneTurn(generated, [{ kind: "empty row", form: EMPTY_USER_ROW }]),
  },
  {
    name: "an empty user row between two steps",
    enters: ["an empty row"],
    build: (generated) =>
      oneTurn(generated, [
        step({ text: 0 }),
        { kind: "empty row", form: EMPTY_USER_ROW },
        step({ text: 1 }),
      ]),
  },
  {
    name: "a tool message before the first prompt",
    enters: ["a step with calls", "an orphan result"],
    build: (generated) =>
      oneTurn(generated, [step({ calls: [null] })], { opening: "an orphan tool message" }),
  },
  {
    name: "string content in a prompt and a synthetic row",
    enters: ["string content"],
    build: (generated) => ({
      config: generated.config,
      turns: [
        {
          prompt: { texts: [0], file: false, asString: true },
          rows: [step({ text: 0 }), { kind: "synthetic", text: 1, asString: true }],
        },
      ],
      ending: "new prompt",
      opening: "nothing",
    }),
  },
];

/**
 * Every response shape the Anthropic docs show, T? X? (T? C){1,3} (T: a thinking block, X: text,
 * C: a call; a progress update sits right before the call it introduces), each block sequence once
 * (49), under every config.
 */
const SHAPES: readonly ResponseGen[] = [
  ...new Map(
    [false, true].flatMap((lead) =>
      [false, true].flatMap((withText) =>
        [1, 2, 3].flatMap((count) =>
          Array.from({ length: 2 ** count }, (_, mask): [string, ResponseGen] => {
            const before = Array.from({ length: count }, (__, call) => ((mask >> call) & 1) === 1);
            const name = [
              lead ? "T" : "",
              withText ? "X" : "",
              ...before.map((t) => (t ? "TC" : "C")),
            ].join("");
            const shape = step({
              lead: lead ? [SIGNED] : [],
              text: withText ? 0 : null,
              calls: before.map((t) => (t ? SIGNED : null)),
            });
            return [name, shape];
          })
        )
      )
    )
  ),
].map(([, shape]) => shape);
const shapeName = (shape: ResponseGen): string =>
  [
    ...shape.lead.map(() => "T"),
    shape.text === null ? "" : "X",
    ...shape.calls.map((t) => (t ? "TC" : "C")),
  ].join("");
const DOCUMENTED_SHAPES: readonly Construction[] = SHAPES.flatMap((shape) =>
  CONFIGS.map(
    (config): Construction => ({
      name: `documented shape ${shapeName(shape)} (${config})`,
      enters: ["a step with calls"],
      build: (generated) => oneTurn(generated, [shape], { config }),
    })
  )
);

/** The other-provider law's states, and the constructions that enter them for Google. */
const OTHER_STATES: readonly State[] = [
  "three user messages next to a file",
  "an empty row",
  "string content",
  "an interrupted step before [CONTINUE]",
];
const OTHER_CONSTRUCTED: readonly Construction[] = [
  {
    // The step's media row meets the next prompt: a file ends it, so no text joins.
    name: "a tool step with media before the next prompt (google)",
    enters: ["a step with calls"],
    build: (generated) =>
      oneTurn(generated, [step({ text: 0, calls: [null], media: true })], { config: OTHER }),
  },
  {
    name: "three user messages next to a file (google)",
    enters: ["three user messages next to a file"],
    build: () => ({
      config: OTHER,
      turns: [{ prompt: { texts: [0, 1, 2], file: true, asString: false }, rows: [] }],
      ending: "new prompt",
      opening: "nothing",
    }),
  },
  {
    name: "an empty assistant row between two prompts of string content (google)",
    enters: ["an empty row", "string content"],
    build: () => ({
      config: OTHER,
      turns: [
        {
          prompt: { texts: [0, 5], file: false, asString: true },
          rows: [{ kind: "empty row", form: 1 }],
        },
        { prompt: { texts: [1], file: false, asString: true }, rows: [] },
      ],
      ending: "in turn",
      opening: "nothing",
    }),
  },
  {
    name: "an empty user row between two prompts (google)",
    enters: ["an empty row"],
    build: (generated) =>
      oneTurn(generated, [{ kind: "empty row", form: EMPTY_USER_ROW }], { config: OTHER }),
  },
  {
    // Other providers keep every reasoning part, so the step stays between the two user rows.
    name: "an interrupted reasoning-only step before [CONTINUE] (google)",
    enters: ["an interrupted step before [CONTINUE]"],
    build: (generated) =>
      oneTurn(generated, [{ kind: "interrupted", deltas: 2, text: null }], {
        config: OTHER,
        ending: "in turn",
      }),
  },
];

/** The constructions that enter one of `states`, each declaring only the states the property names. */
const constructedFor = (states: readonly State[], constructions: readonly Construction[]) =>
  constructions.flatMap((construction) => {
    const enters = construction.enters.filter((state) => states.includes(state));
    return enters.length === 0 ? [] : [{ ...construction, enters }];
  });
/**
 * A property's histories: every law needs a step with calls, so each declares that state. The
 * wire configs' laws draw from every wire config and the shared constructions.
 */
const histories = (
  lawStates: readonly State[],
  extra: readonly Construction[] = [],
  draw: { arbitrary: fc.Arbitrary<History>; constructions: readonly Construction[] } = {
    arbitrary: historyArb,
    constructions: CONSTRUCTED,
  }
) => {
  const states: readonly State[] = [
    "a step with calls",
    ...lawStates.filter((state) => state !== "a step with calls"),
  ];
  return {
    arbitrary: draw.arbitrary,
    runs: 100,
    fixedSeeds: [1],
    bases: 2,
    states,
    measured: ALL_STATES.filter((state) => !states.includes(state)),
    constructed: constructedFor(states, [...draw.constructions, ...extra]),
  };
};

// ---------------------------------------------------------------------------------------------
// Calibrations: wrong answers each law must reject.
// ---------------------------------------------------------------------------------------------

type RawBlock = Record<string, unknown>;
interface RawMessage {
  role: string;
  content: RawBlock[];
}

/** The trace with the request's messages edited, or undefined when the history sent none. */
function withWire(
  trace: readonly Observation[],
  edit: (messages: RawMessage[]) => RawMessage[] | undefined
): readonly Observation[] | undefined {
  const wire = observed(trace, WIRE) as Outcome<unknown> | undefined;
  if (wire === undefined || "threw" in wire || !Array.isArray(wire.returned)) return undefined;
  const edited = edit(structuredClone(wire.returned) as RawMessage[]);
  return edited === undefined
    ? undefined
    : trace.map((observation) =>
        observation.checkpoint === WIRE
          ? { ...observation, value: { returned: edited } }
          : observation
      );
}

/** The old rebuild: one response cut after its first call, its results cut with it. */
function splitAfterFirstCall(messages: RawMessage[]): RawMessage[] | undefined {
  const index = messages.findIndex(
    (message) =>
      message.role === "assistant" &&
      message.content.filter((block) => block.type === "tool_use").length > 1
  );
  if (index < 0 || messages[index + 1]?.role !== "user") return undefined;
  const content = messages[index].content;
  const cut = content.findIndex((block) => block.type === "tool_use") + 1;
  const firstIds = content
    .slice(0, cut)
    .flatMap((block) => (block.type === "tool_use" ? [block.id] : []));
  const results = messages[index + 1].content;
  const first = results.filter(
    (block) => block.type === "tool_result" && firstIds.includes(block.tool_use_id)
  );
  return [
    ...messages.slice(0, index),
    { role: "assistant", content: content.slice(0, cut) },
    { role: "user", content: first },
    { role: "assistant", content: content.slice(cut) },
    { role: "user", content: results.filter((block) => !first.includes(block)) },
    ...messages.slice(index + 2),
  ];
}

const lastUserText = (messages: RawMessage[]): RawBlock | undefined =>
  messages
    .filter((message) => message.role === "user")
    .at(-1)
    ?.content.filter((block) => block.type === "text")
    .at(-1);

/** The merge decision D8 replaced: two text blocks next to each other in a user message joined with "\n". */
function joinUserTexts(messages: RawMessage[]): RawMessage[] | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const at = message.content.findIndex(
      (block, index) => block.type === "text" && message.content[index + 1]?.type === "text"
    );
    if (at < 0) continue;
    const [before, after] = message.content.slice(at, at + 2);
    message.content.splice(at, 2, {
      type: "text",
      text: `${String(before.text)}\n${String(after.text)}`,
    });
    return messages;
  }
  return undefined;
}

/** Two OpenAI user input items that meet sent as one item, each part kept. */
function oneUserItem(items: RawMessage[]): RawMessage[] | undefined {
  const at = items.findLastIndex(
    (item, index) => item.role === "user" && items[index + 1]?.role === "user"
  );
  if (at < 0) return undefined;
  items[at].content.push(...items[at + 1].content);
  items.splice(at + 1, 1);
  return items;
}

// ---------------------------------------------------------------------------------------------
// The laws.
// ---------------------------------------------------------------------------------------------

const POLL_LIMIT =
  'Every poll of a run but its last leaves the request with its result: this law accepts each of them sent or left out, whole, and "a poll run keeps its last poll" judges which.';
const CORRUPT_STATES: readonly State[] = [
  "a lost tool message",
  "a lost result",
  "an orphan result",
  "a result in a later tool message",
  "a repeated result",
  "an empty row",
];

oracleProperty({
  id: "provider-request-no-throw",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history of model messages, well-formed or corrupt (a lost tool message, a lost, orphan, misplaced or repeated result, an empty row), and every config (Anthropic with thinking off, off with every reasoning part stripped, manual and adaptive thinking; OpenAI, with server-side storage or without it (ZDR)), the stage returns, and the AI SDK builds the request from its output without throwing.",
    authority:
      'AGENTS.md: invalid persisted state is sanitized at request time and never reaches a provider request. modelMessageTransform.ts, keepSendableParts: calls and results not answered in place are dropped "to keep the request valid and self-healing". The AI SDK refuses a call without its result before sending (ai convert-to-language-model-prompt.ts, MissingToolResultsError; observed).',
    limits:
      "A call ID is used once. Provider-executed tool calls and results inside an assistant message are not generated.",
  },
  histories: histories([...CORRUPT_STATES]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: (_plan, observations) => checkNoThrow(observations),
  calibrations: [
    {
      name: "the stage passes a result that sits after the next user message through",
      law: "no throw",
      history: { constructed: "a result in a tool message after the next user message" },
      driver: (plan, observe) => drive(plan, observe, (messages) => messages),
    },
  ],
});

oracleProperty({
  id: "provider-request-tool-calls-answered-in-place",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, every Anthropic tool_use is answered by a tool_result in the next message, every tool_result answers a tool_use of the message before it and comes before the message's other blocks, every OpenAI function_call has its function_call_output and every output names an earlier call, and the calls on the wire are exactly the calls answered in place: those whose result is in the tool message right after their step. A result anywhere else leaves the request, and so does its call.",
    authority: `Anthropic, ${TOOL_CALLS_DOC}: "Tool result blocks must immediately follow their corresponding tool use blocks in the message history", and "the tool_result blocks must come FIRST in the content array". OpenAI, ${FUNCTION_CALLING_DOC}: "When the model calls a function, you must execute it and return the result", and its output references "a specific model tool call". ${DECISION} (P-DQ3 A): calls and results pair by position.`,
    limits: `${POLL_LIMIT} A call ID is used once (the rule for a repeated ID is assumed).`,
  },
  histories: histories([...CORRUPT_STATES, "a run of no-progress task_await polls"]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: checkToolCalls,
  calibrations: [
    {
      name: "a tool_result answers a call the message before it does not hold",
      law: "tool calls answered in place",
      history: { constructed: "parallel calls with a thinking block before each" },
      corrupt: (trace) =>
        withWire(trace, (messages) => {
          const result = messages
            .flatMap((message) => message.content)
            .find((block) => block.type === "tool_result");
          if (result === undefined) return undefined;
          result.tool_use_id = "ghost";
          return messages;
        }),
    },
  ],
});

oracleProperty({
  id: "provider-request-no-empty-block",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, no message of the request is empty, no text block is empty, and no assistant text block holds only whitespace; the final assistant message may be empty.",
    authority: `${MESSAGES_DOC}: TextBlockParam text "minLength: 1". The API's errors, observed: "all messages must have non-empty content except for the optional final assistant message" (tests/ipc/streaming/emptyAssistantMessage.test.ts, commit ecc2e22c4) and "text content blocks must contain non-whitespace text" (commit eaada41e6).`,
    limits: `Whitespace-only user text is kept as written (${DECISION}, P-DQ5 A); sending refuses it upstream.`,
  },
  histories: histories([
    "an empty row",
    "an orphan result",
    "an interrupted step before [CONTINUE]",
    "string content",
  ]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: (plan, observations) => checkNoEmptyBlock(plan, observations),
  calibrations: [
    {
      name: "a whitespace-only text block in an assistant message",
      law: "no empty block",
      history: { constructed: "parallel calls with a thinking block before each" },
      corrupt: (trace) =>
        withWire(trace, (messages) => {
          const assistant = messages.find((message) => message.role === "assistant");
          if (assistant === undefined) return undefined;
          assistant.content.unshift({ type: "text", text: "\n\n" });
          return messages;
        }),
    },
  ],
});

oracleProperty({
  id: "provider-request-user-text-stays",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, every user text and file reaches the request whole and in order, and user messages that meet once the stage drops what stood between them (an empty reply, an interrupted step before [CONTINUE]) stay apart: separate blocks of one Anthropic message, separate OpenAI input items.",
    authority: `${DECISION_D8} (D8 A, replacing P-DQ6 B for user messages): "when an empty reply is dropped, the next user row joins the earlier user message as a separate text block, so the earlier block keeps its bytes and the prefix extends", and "user rows that meet become separate blocks of one message". ${LEAD}: for OpenAI, separate input items. ${MESSAGES_DOC}: "Consecutive user or assistant turns in your request will be combined into a single turn". ${DECISION}: every user text stays, whole and in order (L4).`,
    limits: `Whitespace-only user text is kept as written (${DECISION}, P-DQ5 A). Other providers keep the merge, their texts joined with "\\n" (transformModelMessages): "${OTHER_LAW}" judges them, at the stage's output.`,
  },
  histories: histories(
    [
      "three user messages next to a file",
      "an interrupted step before [CONTINUE]",
      "an empty row",
      "string content",
    ],
    [
      {
        name: "an interrupted reasoning-only step before [CONTINUE] (openai)",
        enters: ["an interrupted step before [CONTINUE]"],
        build: (generated) =>
          oneTurn(generated, [{ kind: "interrupted", deltas: 2, text: null }], {
            config: "openai",
            ending: "in turn",
          }),
      },
    ]
  ),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: checkUserText,
  calibrations: [
    {
      name: "the last of the user texts that meet is dropped",
      law: "user text stays",
      history: { constructed: "three user messages next to a file" },
      corrupt: (trace) =>
        withWire(trace, (messages) => {
          const user = messages.filter((message) => message.role === "user").at(-1);
          const last = lastUserText(messages);
          if (user === undefined || last === undefined) return undefined;
          user.content = user.content.filter((block) => block !== last);
          return messages;
        }),
    },
    {
      name: "user texts that meet joined with a newline (the merge before D8)",
      law: "user text stays",
      history: { constructed: "three user messages next to a file" },
      corrupt: (trace) => withWire(trace, joinUserTexts),
    },
    {
      name: "the [CONTINUE] sentinel sent in the OpenAI input item of the prompt before it",
      law: "user text stays",
      history: { constructed: "an interrupted reasoning-only step before [CONTINUE] (openai)" },
      corrupt: (trace) => withWire(trace, oneUserItem),
    },
  ],
});

/** Consecutive user messages as one message each, their parts side by side: no text joins. */
function userMessagesSideBySide(messages: ModelMessage[]): ModelMessage[] {
  return messages.reduce<ModelMessage[]>((merged, message) => {
    const last = merged.at(-1);
    if (message.role !== "user" || last?.role !== "user") return [...merged, message];
    const parts = (content: typeof message.content) =>
      typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    merged[merged.length - 1] = {
      role: "user",
      content: [...parts(last.content), ...parts(message.content)],
    };
    return merged;
  }, []);
}

/** The stage as it runs for OpenAI, where user messages that meet stay apart (D8). */
const stageAsForOpenAI = (messages: ModelMessage[]) =>
  transformModelMessages(sanitizeAssistantModelMessages(messages), "openai");

oracleProperty({
  id: "provider-request-other-providers-merge-user-messages",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      'For every history and a provider other than Anthropic and OpenAI, user messages that meet once the stage drops what stood between them (an empty row) become one message of the stage\'s output: every part of each in order, and where one ends in text and the next starts with text, the two texts join with "\\n". Every other user message stays as it is.',
    authority: `${DECISION} (P-DQ6 B): user messages that meet merge, their texts joined with "\\n" where text meets text (modelMessageTransform.ts, mergeConsecutiveUserMessages). ${DECISION_D8} (D8 A) keeps them apart for Anthropic and OpenAI only. ${LEAD}: other providers keep the merge (D8's limit), judged at the stage's output.`,
    limits:
      "Google stands for every other provider: the stage treats them alike. No SDK here builds their request, so the stage's output is judged, not the request. The stage keeps every reasoning part for them, so a reasoning-only step stays between the user messages around it.",
  },
  histories: histories(OTHER_STATES, [], {
    arbitrary: otherHistoryArb,
    constructions: OTHER_CONSTRUCTED,
  }),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: (_plan, observations, expected) => checkOtherUserMessages(observations, expected),
  calibrations: [
    {
      name: "user messages that meet stay apart, as D8 sends them for Anthropic and OpenAI",
      law: OTHER_LAW,
      history: { constructed: "three user messages next to a file (google)" },
      driver: (plan, observe) => drive(plan, observe, stageAsForOpenAI),
    },
    {
      name: "user messages that meet become one message of separate blocks, no text joined",
      law: OTHER_LAW,
      history: {
        constructed: "an empty assistant row between two prompts of string content (google)",
      },
      driver: (plan, observe) =>
        drive(plan, observe, (messages) => userMessagesSideBySide(stageAsForOpenAI(messages))),
    },
  ],
});

oracleProperty({
  id: "provider-request-thinking-unchanged",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history with Anthropic thinking on (manual or adaptive), the request's thinking and redacted_thinking blocks are exactly the history's replayable blocks, in order: each run of reasoning parts closed by a signed part as one thinking block with the run's text and that signature, each redacted part as one redacted_thinking block with its data.",
    authority: `${MESSAGES_DOC}: "Thinking blocks must be passed back unmodified and in their original order", and redacted data goes back "exactly as returned by the API". ${THINKING_DOC}: the sequence of consecutive thinking blocks "must match what the model generated in the original request: you can't rearrange, edit, or partially drop them".`,
    limits:
      "Thinking off makes no promise here, and strip removes every block by design (messagePipeline.ts, anthropicStripReasoning). The thinking-replay receipt's strip runs after this stage.",
  },
  histories: histories([
    "a thinking block streamed in parts",
    "a redacted thinking block",
    "a thinking block between a step's calls",
    "an open turn that starts with text",
  ]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: checkThinking,
  calibrations: [
    {
      name: "a thinking block's text is edited",
      law: "thinking goes back unchanged",
      history: { constructed: "a signed thinking run streamed in three parts" },
      corrupt: (trace) =>
        withWire(trace, (messages) => {
          const block = messages
            .flatMap((message) => message.content)
            .find((b) => b.type === "thinking");
          if (block === undefined) return undefined;
          block.thinking = `${String(block.thinking)}x`;
          return messages;
        }),
    },
  ],
});

oracleProperty({
  id: "provider-request-one-response-one-message",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, each step (one model message per response, its tool message right after it) reaches the request as the SDK sent it within its turn: one assistant message, its blocks in their order, and its tool results first in the next message, minus what the stage removes (whitespace-only text, reasoning the provider cannot replay, calls not answered in place, every reasoning part when stripping, and reasoning-only messages for OpenAI and for Anthropic with thinking off). With manual thinking alone, the open turn's first assistant message (the first after the last user message that no tool result joins) has its thinking blocks moved to its front, their order kept.",
    authority: `${TOOL_CALLS_DOC}: "add the response's content unchanged as an assistant message". ${THINKING_DOC}: thinking blocks go back "complete and unmodified"; "A tool-use loop is one assistant turn"; "In extended (manual) mode, the API additionally enforces that the final assistant turn of a thinking-enabled request starts with a thinking block. Adaptive mode relaxes this"; thinking is toggled between turns, so a finished turn need not start with thinking. ${EXTENDED_THINKING_DOC}: manual mode adds that one requirement. promptCachePrefix.inTurnVsRebuild.test.ts: the rebuild sends the bytes the turn sent. ${DECISION}: P-DQ1 A (replay each response unchanged), P-DQ2 A (manual thinking only, the open turn's first message only, no placeholder), P-DQ4 A (reasoning-only messages).`,
    limits: `A row persisted without step boundaries (stepStartPartIndices) is split before conversion (insertStepStartPartsForSdk), outside this stage. ${POLL_LIMIT} Reasoning-only messages of other providers are not judged.`,
  },
  histories: {
    ...histories(
      [
        "a step with calls",
        "a thinking block between a step's calls",
        "text before a step's thinking",
        "an open turn that starts with text",
        "a run of no-progress task_await polls",
      ],
      DOCUMENTED_SHAPES
    ),
    bases: 1,
  },
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: checkOneMessage,
  calibrations: [
    {
      name: "the old rebuild cuts [P1, A, P2, B] after A",
      law: "one response, one message",
      history: { constructed: "parallel calls with a thinking block before each" },
      corrupt: (trace) => withWire(trace, splitAfterFirstCall),
    },
  ],
});

oracleProperty({
  id: "provider-request-poll-run-keeps-its-last-poll",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, each run of identical no-progress task_await polls keeps exactly its last poll and that poll's result in the request. A poll is an assistant message that holds only a task_await call, answered by a result in which every task still waits (queued, starting, running or awaiting its report) with no output; a run is polls of one input next to each other in the request, including polls that meet only once the stage removed what lay between them. Every other task_await call and result stays.",
    authority: `${DECISION_2} (PT-L7). modelMessageTransform.ts, coalesceConsecutiveNoProgressTaskAwaitPairs: "A poll pair leaves when the next pair is the same no-progress poll (same input), so each run keeps only its last pair", because such polls "add near-duplicate tool messages to provider context". toolDefinitions.ts, TaskAwaitToolActiveResultSchema: the statuses of a task that has not reported, and its optional output.`,
    limits:
      "A call ID is used once. The active status `backgrounded` (TaskAwaitToolActiveResultSchema) is not generated.",
  },
  histories: histories([
    "a run of no-progress task_await polls",
    "a poll run across a removed row or part",
    "a pair shaped like a poll before a poll",
  ]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: checkPolls,
  calibrations: [
    {
      name: "the request keeps every poll of the run",
      law: "a poll run keeps its last poll",
      history: { constructed: "a run of three no-progress task_await polls" },
      driver: (plan, observe) => drive(plan, observe, sanitizeAssistantModelMessages),
    },
  ],
});

oracleProperty({
  id: "provider-request-assistant-text-merges",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and an Anthropic config, the stage's output has no text-only assistant message (string content, or text parts only) right after an assistant message without a tool call.",
    authority: `${DECISION_2} (PT-L8, from P-DQ6 B: the consecutive-role merges stay). ${MESSAGES_DOC}: "Consecutive user or assistant turns in your request will be combined into a single turn".`,
    limits:
      "Judged on the stage's output, not the request: the SDK sends consecutive assistant messages as one, so the request shows no boundary between them. OpenAI is not judged.",
  },
  histories: histories([
    "an assistant row right after one without a call",
    "a request that opens with an assistant row",
  ]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: (plan, observations) => checkAssistantText(plan, observations),
  calibrations: [
    {
      name: "the stage leaves a synthetic row apart from the step before it",
      law: "assistant text merges",
      history: { constructed: "a synthetic row after a step without calls (anthropic off)" },
      driver: (plan, observe) => drive(plan, observe, sanitizeAssistantModelMessages),
    },
  ],
});

oracleProperty({
  id: "provider-request-input-stays",
  owns: [
    "src/browser/utils/messages/modelMessageTransform.ts#transformModelMessages",
    "src/node/services/messagePipeline.ts#sanitizeAssistantModelMessages",
    "src/browser/utils/messages/modelMessageTransform.ts#coalesceAssistantParts",
  ],
  law: {
    statement:
      "For every history and config, the stage leaves its input as it was: the model messages it was given serialize the same after the call.",
    authority: `${DECISION} (F7): transformModelMessages must not edit its input when a law covers it cheaply, as here (input unchanged after the call). messagePipeline.ts, sanitizeAssistantModelMessages: "Avoid mutating the original message (which can be reused in debug logging)".`,
    limits: "Only what JSON shows is compared: object identity is not.",
  },
  histories: histories(["a thinking block streamed in parts", "string content"]),
  resolve,
  model,
  reached: (plan, _trace, expected) => reached(plan, expected),
  driver: (plan, observe) => drive(plan, observe),
  check: (_plan, observations, expected) => checkInput(observations, expected),
  calibrations: [
    {
      name: "the input loses its messages",
      law: "input stays as given",
      history: { constructed: "a signed thinking run streamed in three parts" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === INPUT ? { ...observation, value: "[]" } : observation
        ),
    },
  ],
});
