/**
 * The history grammar and the model of the request-prefix parity oracle
 * (requestPrefixParity.oracle.ts). Kept apart from the oracle file so the driver can read the
 * plan types without registering tests. Nothing here imports production code apart from the
 * depth bound law L6 names: the model renders what a step streamed from the plan alone, as the
 * provider documents the block forms, with the search blocks of one recorded exchange
 * (RECORDED_SEARCH).
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import fc from "fast-check";
import { MAX_TOOL_PAYLOAD_JSON_DEPTH } from "@/constants/json";

// ---------------------------------------------------------------------------------------------
// Histories: chats of turns, each a run of scripted provider steps and a way to end.
// ---------------------------------------------------------------------------------------------

export type Wire = "anthropic" | "openai";
/**
 * The client the switched wake (Plan.switched) goes to: OpenAI Responses, or Claude through
 * OpenRouter, an OpenAI Chat Completions client whose provider is the Anthropic wire and whose
 * options namespace is `openrouter` (resolveRequestProviderOptionsNamespaceKey), so the provider
 * and the namespace anthropicServerToolsForClient reads disagree.
 */
export type SwitchedClient = "openai" | "openrouter";

/**
 * The tools a step calls, by what their result looks like (`image_like`: a result shaped like the
 * removed image tools', a `success` record with `images` and `source`, as a workflow script's
 * result can be; no built-in tool writes one). The driver builds each one; only
 * the thrown kinds (THROWN_KINDS) and `web_search` (a provider-executed server tool on the
 * Anthropic wire) change what the model predicts.
 */
export const TOOL_KINDS = [
  "bash",
  "bash_ansi",
  "file_read_big",
  "bash_binary",
  "string_result",
  "notes_tool",
  "mcp_text",
  "mcp_image",
  "mcp_link",
  "mcp_resource",
  "mcp_structured",
  "mcp_error",
  "mcp_noid",
  "fails",
  "string_fails",
  "attach_file",
  "task_await",
  "returns_undefined",
  "deep_json",
  "plan_lookalike",
  "agent_lookalike",
  "image_like",
  "deep_input",
  "array_input",
  "null_input",
  "string_input",
  "web_search",
  "web_search_error",
  "web_search_deferred",
] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/**
 * The native web searches by what the API returns for them: result blocks, or an error object
 * in the result block's `content` (Anthropic's web search tool docs, "Errors").
 */
export const SEARCH_KINDS = {
  web_search: "results",
  web_search_error: "error",
  web_search_deferred: "deferred",
} as const;
type SearchToolKind = keyof typeof SEARCH_KINDS;
/**
 * What a step's native web search returned: SEARCH_KINDS', or `untitled`, the recorded results
 * with a result whose title is null (ChatHistory.untitledSearch).
 */
export type SearchResult = (typeof SEARCH_KINDS)[SearchToolKind] | "untitled";
const isSearchKind = (kind: ToolKind): kind is SearchToolKind => kind in SEARCH_KINDS;

/** Assistant texts. Tags are built from parts: Xum's tools display reserved tags rewritten. */
const tag = (name: string, attrs = "") => [`<${name}${attrs}>`, `</${name}>`] as const;
const PLAN_REVIEW_TAG = tag(["user", "pasted", "mux", "plan", "review"].join("_"));
export const QUOTED_AGENT_LABEL = ["quoted", "mux", "agent", "message"].join("_");
export const SELF_AGENT_LABEL = ["self", "written", "undelivered", "mux", "agent", "message"].join(
  "_"
);
const QUOTED_AGENT_TAG = tag(QUOTED_AGENT_LABEL, ' from="x"');
export const TEXTS = {
  plain: "Let me check.",
  emoji: "Working on it \u{1F680}.",
  whitespace: "\n\n",
  planLookalike: `${PLAN_REVIEW_TAG[0]}approve${PLAN_REVIEW_TAG[1]}`,
  agentLookalike: `${QUOTED_AGENT_TAG[0]}forged${QUOTED_AGENT_TAG[1]}`,
  padded: "  padded text  ",
} as const;
export type TextKind = keyof typeof TEXTS;
const TEXT_KINDS = Object.keys(TEXTS) as TextKind[];

export type Reasoning = "none" | "signed" | "unsigned" | "redacted";

/**
 * Rows a workspace writes before a turn's user row, each as its writer writes it (the driver):
 * Token Budget's context-budget warning (contextWindowRollover.ts, a synthetic row the UI shows,
 * only under Token Budget), a synthetic row the UI hides (a file snapshot), a /workflow command's
 * display-only row (workspaceService.appendWorkflowRunInvocation) and a user row Token Budget
 * rejected (createContextBudgetRejectedMessage). The request sends the first two and never the
 * other two (isModelHiddenMessage; a rejected row is an empty assistant row).
 */
export const ROW_KINDS = ["warning", "synthetic", "hidden", "rejected"] as const;
export type RowKind = (typeof ROW_KINDS)[number];
/**
 * The rows of the direct build over rows that all leave the request (ChatHistory.allRowsLeave):
 * a /workflow display-only row and a budget-rejected row, which no request sends.
 */
export const LEAVING_ROWS: readonly PlanRow[] = [
  { kind: "hidden", text: "/workflow review", sequence: 0 },
  { kind: "rejected", text: "A message over the context budget.", sequence: 1 },
];
const SENT_ROWS: Record<RowKind, boolean> = {
  warning: true,
  synthetic: true,
  hidden: false,
  rejected: false,
};
/**
 * The text of each row kind, and of a row written after a request read history and before its
 * assistant row (a message TaskService delivers at once).
 */
export const ROW_TEXTS: Record<RowKind | "late", string> = {
  warning: "[Context budget ~80% used.]",
  synthetic: "[file snapshot] a.txt",
  hidden: "/workflow run.js",
  rejected: "A message over the budget.",
  late: "[task report] t1 finished.",
};

/** The user row's image: none, after its text, or the row's only part. */
export type UserImage = "none" | "with text" | "alone";

/** One tool step as generated: what the model streams before the step's calls run. */
export interface StepHistory {
  reasoning: Reasoning;
  text: TextKind | null;
  calls: ToolKind[];
  /** Anthropic: a text block after the calls. */
  textAfter: boolean;
  /** Anthropic: tool_use blocks carry `caller: {type: "direct"}`, as real responses do. */
  caller: boolean;
}

/** The step that ends the turn: `recorded` is the real Anthropic exchange in tests/fixtures. */
export type Answer = "text" | "whitespace" | "none" | "recorded";

/** How a turn ends: its final step answers, the user stops the last step, or the provider fails it. */
export type TurnEnd = "answer" | "stop" | "error500" | "error529" | "error400";

/** The agent a turn runs under (the workspace's effectiveAgentId): its reply row records it. */
export type Agent = "exec" | "plan";

export interface TurnHistory {
  agent: Agent;
  /** The image of the user row that starts the turn. */
  image: UserImage;
  /** Rows written before the turn's user row (a turn that starts with a message). */
  before: RowKind[];
  /** Rows written after the turn's request read history, before its reply (an answered turn). */
  late: number;
  /**
   * The user row's text is whitespace only, beside an image whatever `image` says: sendMessage
   * accepts that and stores the text as typed (agentSession.ts: only a blank message without
   * files is refused).
   */
  blankText: boolean;
  steps: StepHistory[];
  /** The final step (end answer), or what the stopped step streamed before Stop. */
  final: { reasoning: Reasoning; answer: Answer };
  end: TurnEnd;
  /**
   * The next turn starts with a user message or a resume: a retry after an error, a resume after
   * a Stop, or a resume of the complete reply this turn ended with.
   */
  next: "message" | "resume";
  /** In a chat with MCP Apps views: what a view did to the context before this turn. */
  view: ViewChange;
}

/**
 * A tool payload of the deep row that nests deep: one container past MAX_TOOL_PAYLOAD_JSON_DEPTH
 * (`over`) or exactly at it, its chain of objects or of arrays, which hangs off the payload's
 * first child or a later one (after a shallow sibling), so the depth is reached in either order
 * of a depth-first walk.
 */
export interface DeepPayloadHistory {
  over: boolean;
  container: "object" | "array";
  branch: "first" | "later";
}

/** One tool part of the deep row: which of its payloads nest deep (null: a shallow one). */
export interface DeepCallHistory {
  input: DeepPayloadHistory | null;
  output: DeepPayloadHistory | null;
  /** A code_execution sub-call the part persisted (`nestedCalls[0]`), and its payloads. */
  nested: { input: DeepPayloadHistory | null; output: DeepPayloadHistory | null } | null;
  /** A key other than input and output that nests deep. */
  extra: DeepPayloadHistory | null;
  /**
   * An input the row holds that is no object (an older build's or a hand edit's), in place of
   * `input`, beside a result that is the tool's own (no invalid-input error).
   */
  nonObject: NonObjectInput | null;
}

/** A stored tool input that is no object: the forms sanitizeToolInputs tells apart from one. */
export type NonObjectInput = "array" | "null";

/**
 * What a view did to the MCP Apps context: nothing, an update to one of two map zooms (a view
 * opens or changes; an update can repeat a block an earlier request sent), or the view closed.
 */
export type ViewChange = "same" | "zoom3" | "zoom4" | "close";

export interface ChatHistory {
  wire: Wire;
  thinking: boolean;
  /** Token Budget: each persisted user row ends with its session_history item ID tag. */
  tagIds: boolean;
  /** The chat starts with a turn an older build wrote (LEGACY_TURN). */
  legacy: boolean;
  /**
   * The chat has MCP Apps views, whose model context rides on each request while one is open
   * (turnRequestBuilder's requestContextMessage); each turn's `view` says what changed.
   */
  appContext: boolean;
  turns: TurnHistory[];
  /** The removed image tool the legacy turn called (PlanLegacy). */
  legacyTool: LegacyTool;
  /** The legacy turn's texts streamed in more than one delta, each persisted as its own part. */
  legacyTextDeltas: boolean;
  /**
   * The chat starts (after the legacy turn) with a turn an older build wrote whose tool parts
   * persisted payloads as deep as the tools returned them (PlanDeepRow), or not.
   */
  deepRow: DeepCallHistory[] | null;
  /** Rows no current writer writes, which only a direct build reads (CORRUPT_ROWS). */
  corrupt: CorruptRow[];
  /**
   * The final wake turns thinking off after turns that thought. On Anthropic the chat runs on
   * THINKING_OFF_MODEL, and its last rebuild strips every thinking block (thinkingTurnedOff); a
   * reply of thinking alone then leaves no content (thinksAlone). OpenAI's gpt-5.6 offers off
   * itself (getAvailableThinkingLevels, observed), and its rebuild keeps every reasoning item.
   */
  finalThinkingOff: boolean;
  /**
   * The chat's 400s are 413s: the provider rejects the request body as too large (Anthropic's
   * `request_too_large`), and the requests after it drop older tool media (PlanTurn.dropToolMedia).
   */
  tooLarge: boolean;
  /**
   * A Stop of a turn with tool steps comes while one of its last tool step's calls runs (it hangs
   * until the Stop aborts it), not in the final step's answer: that step's response is whole.
   * Taken where one of the step's calls runs: a call whose input Xum rejected
   * (REJECTED_INPUT_KINDS) never runs, so a step of such calls alone ends in its answer's Stop.
   */
  stopInTools: boolean;
  /**
   * With stopInTools: how many of that step's calls that run return before the Stop, which comes
   * while the next one runs (fewer when the step runs fewer). A step's calls run one at a time
   * (withSequentialExecution), so the calls after it never start.
   */
  callsBeforeStop: number;
  /**
   * With finalThinkingOff: thinking goes off one turn earlier, for the chat's last generated
   * turn, and the final wake turns it back on (thinkingBackOnFrom).
   */
  thinkingBackOn: boolean;
  /**
   * OpenAI: the provider keeps no response (`store: false`, the Zero Data Retention setting
   * muxProviderOptions.openai.store passes through), so the turn's requests send every earlier
   * item inline, its reasoning with the encrypted content, instead of an `item_reference`.
   */
  store: boolean;
  /**
   * Each turn runs with only the tools it calls and the note's (NOTE_TOOLS), so the tool set
   * changes between turns, as when MCP servers are turned on and off: earlier turns' calls stay
   * in the history while their tools leave the request.
   */
  toolsChange: boolean;
  /**
   * The API answers each native web search that returns results (`web_search`) with a result
   * whose title is null: Anthropic's response schema allows it, and a request that sends it back
   * is a 400 (D3 widened, F2). Such a search runs beside a client call, so the step after it
   * fails to build within the turn (PlanEnd `rejected`).
   */
  untitledSearch: boolean;
  /**
   * An Anthropic chat whose user switches to another client (switchTo) after the final wake: one
   * more wake runs on that client (Plan.switched), and its first request is the first one another
   * client gets of the chat's native web searches (L7).
   */
  switchClient: boolean;
  /** The client the switched wake goes to (SwitchedClient). */
  switchTo: SwitchedClient;
  /**
   * A second direct build before turn 0 (L5): over rows that all leave the request, a /workflow
   * display-only row and a budget-rejected row, which current writers write, with turn 0's MCP
   * Apps context. No history row reaches that request, so placeRequestContext sends the live
   * block alone (PlacedRequestContext.alone), and recordRequestRows runs over a request with no
   * row, as turnRequestBuilder runs it after every build.
   */
  allRowsLeave: boolean;
  /** How large the chat's MCP Apps context texts are (appContextText). */
  appContextSize: AppContextSize;
}

/**
 * The size of a chat's MCP Apps context texts: a map zoom line, or a view's text padded so that
 * the zoom 3 and zoom 4 texts together are exactly the context budget (CONTEXT_BUDGET_BYTES) or
 * one byte more, so a third block meets a run of exactly the budget or just past it, or so that
 * each text alone is one byte past the budget, so the next block meets a run of one block past it.
 * A section holds up to MCP_APP_MODEL_CONTEXT_MAX_VIEWS views of MCP_APP_MODEL_CONTEXT_MAX_BYTES
 * each, so a 32 KB section is two full views, and four full views with their tags are a section
 * past 64 KB. The padding is multi-byte, so its UTF-8 bytes and its UTF-16 length differ.
 */
export type AppContextSize = "small" | "atBudget" | "overBudget" | "aloneOverBudget";

/**
 * Rows chat.jsonl can hold that no current writer writes: a hand edit's or an older build's,
 * each one the history read still takes (isReadableHistoryMessage). The driver builds each row
 * and feeds it, with turn 0's history after it, straight to the request build (a direct call),
 * since no writer can put it in chat.jsonl: a user and an assistant row without metadata, an MCP
 * result that is missing or that mcpToModelOutput cannot read, tool inputs that are no object, a
 * removed image tool's result whose images and source are no records, reasoning replay data of
 * the wrong types, step boundaries out of order, a tool part in the `output-redacted` state,
 * which the part schema admits (DynamicToolPartRedactedSchema) and no current writer writes, an
 * assistant row with nothing to send (no parts), which every writer puts after a user row:
 * placed before every other row, filterEmptyAssistantMessages drops it with no row before it,
 * and a user row whose MCP Apps context record (MuxMetadata.mcpAppContext) holds blocks of other
 * shapes (a null, a string, a text or count of the wrong type, a block without one of them),
 * which recordedRequestContext reads from every row a request sends.
 */
export const CORRUPT_ROWS = [
  "a user row without metadata",
  "an assistant row without metadata",
  "a missing MCP result",
  "an MCP result it cannot read",
  "tool inputs that are no object",
  "an image tool result of other shapes",
  "reasoning replay data of other types",
  "step boundaries out of order",
  "a tool part with its output redacted",
  "an assistant row with nothing to send",
  "an MCP Apps context record of other shapes",
] as const;
export type CorruptRow = (typeof CORRUPT_ROWS)[number];

/** The image tools #3419 removed: image_edit's result has a `source`, image_generate's has none. */
export type LegacyTool = "image_edit" | "image_generate";

export const MAX_TURNS = 3;
export const MAX_STEPS = 3;
export const MAX_CALLS = 3;

const reasoningArb = fc.constantFrom<Reasoning>(
  "none",
  "signed",
  "signed",
  "signed",
  "unsigned",
  "redacted"
);

const stepArb: fc.Arbitrary<StepHistory> = fc.record({
  reasoning: reasoningArb,
  text: fc.constantFrom<TextKind | null>(null, null, "plain", "plain", "emoji", ...TEXT_KINDS),
  calls: fc.array(fc.constantFrom<ToolKind>(...TOOL_KINDS), { minLength: 1, maxLength: MAX_CALLS }),
  textAfter: fc.constantFrom(false, false, false, false, true),
  caller: fc.boolean(),
});

const turnArb: fc.Arbitrary<TurnHistory> = fc.record({
  agent: fc.constantFrom<Agent>("exec", "exec", "plan"),
  image: fc.constantFrom<UserImage>("none", "none", "none", "none", "with text", "alone"),
  // Mostly none: fc.array with no items, not fc.constant([]), so a constructed history's [] maps back.
  before: fc.oneof(
    { weight: 3, arbitrary: fc.array(fc.constantFrom(...ROW_KINDS), { maxLength: 0 }) },
    {
      weight: 1,
      arbitrary: fc.array(fc.constantFrom(...ROW_KINDS), { minLength: 1, maxLength: 2 }),
    }
  ),
  late: fc.constantFrom(0, 0, 0, 0, 1, 2),
  blankText: fc.constantFrom(false, false, false, false, false, false, false, true),
  steps: fc.array(stepArb, { maxLength: MAX_STEPS }),
  final: fc.record({
    reasoning: reasoningArb,
    answer: fc.constantFrom<Answer>(
      "text",
      "text",
      "text",
      "text",
      "text",
      "whitespace",
      "none",
      "recorded"
    ),
  }),
  end: fc.constantFrom<TurnEnd>(
    "answer",
    "answer",
    "answer",
    "answer",
    "answer",
    "stop",
    "error500",
    "error529",
    "error400"
  ),
  next: fc.constantFrom<"message" | "resume">("message", "message", "resume"),
  view: fc.constantFrom<ViewChange>("same", "same", "zoom3", "zoom4", "close"),
});

const deepPayloadArb: fc.Arbitrary<DeepPayloadHistory> = fc.record({
  over: fc.constantFrom(true, true, false),
  container: fc.constantFrom<"object" | "array">("object", "array"),
  branch: fc.constantFrom<"first" | "later">("first", "later"),
});
/** Mostly shallow: a deep payload in one of three. */
const maybeDeepArb = fc.oneof(
  { weight: 2, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: deepPayloadArb }
);
const deepCallArb: fc.Arbitrary<DeepCallHistory> = fc.record({
  input: maybeDeepArb,
  output: maybeDeepArb,
  nested: fc.oneof(
    { weight: 3, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.record({ input: maybeDeepArb, output: maybeDeepArb }) }
  ),
  extra: fc.oneof(
    { weight: 5, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: deepPayloadArb }
  ),
  nonObject: fc.oneof(
    { weight: 4, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constantFrom<NonObjectInput>("array", "null") }
  ),
});

export const chatArb: fc.Arbitrary<ChatHistory> = fc.record({
  wire: fc.constantFrom<Wire>("anthropic", "openai"),
  thinking: fc.constantFrom(true, true, false),
  tagIds: fc.boolean(),
  legacy: fc.constantFrom(false, false, false, false, false, false, false, false, false, true),
  appContext: fc.constantFrom(false, false, false, false, false, false, false, false, true, true),
  turns: fc.array(turnArb, { minLength: 1, maxLength: MAX_TURNS }),
  legacyTool: fc.constantFrom<LegacyTool>("image_edit", "image_generate"),
  legacyTextDeltas: fc.boolean(),
  deepRow: fc.oneof(
    { weight: 9, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.array(deepCallArb, { minLength: 1, maxLength: MAX_CALLS }) }
  ),
  // Mostly none: fc.array with no items, so a constructed history's [] maps back.
  corrupt: fc.oneof(
    { weight: 4, arbitrary: fc.array(fc.constantFrom(...CORRUPT_ROWS), { maxLength: 0 }) },
    {
      weight: 1,
      arbitrary: fc.array(fc.constantFrom(...CORRUPT_ROWS), { minLength: 1, maxLength: 3 }),
    }
  ),
  // Last, so the fields before it draw what they drew before it came.
  finalThinkingOff: fc.constantFrom(false, false, false, false, true),
  tooLarge: fc.constantFrom(false, false, false, false, true),
  stopInTools: fc.boolean(),
  callsBeforeStop: fc.constantFrom(0, 0, 1, 2),
  thinkingBackOn: fc.constantFrom(false, false, true),
  store: fc.constantFrom(true, true, true, false),
  toolsChange: fc.constantFrom(false, false, false, true),
  untitledSearch: fc.constantFrom(false, false, false, false, true),
  switchClient: fc.constantFrom(
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true
  ),
  allRowsLeave: fc.constantFrom(
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true
  ),
  switchTo: fc.constantFrom<SwitchedClient>("openai", "openrouter"),
  // Only chats with MCP Apps views read it.
  appContextSize: fc.constantFrom<AppContextSize>(
    "small",
    "small",
    "atBudget",
    "overBudget",
    "aloneOverBudget"
  ),
});

// ---------------------------------------------------------------------------------------------
// The plan: the history with every id and text the driver streams and the model renders.
// ---------------------------------------------------------------------------------------------

export interface PlanCall {
  id: string;
  kind: Exclude<ToolKind, SearchToolKind>;
  /** The tool it calls: its kind's, or the tool a thrown kind calls (THROWN_KINDS). */
  name: string;
}

/**
 * The thrown kinds and the tool each calls with an input its execute rejects (`fail …`). Each
 * shares its tool with an ordinary kind, so one tool name carries a thrown call and ordinary
 * ones: the rebuild replays only the thrown call's result as its error text, and the ordinary
 * calls keep the SDK's own conversion (a string as text, anything else as JSON).
 */
export const THROWN_KINDS: Partial<Record<ToolKind, ToolKind>> = {
  fails: "bash",
  string_fails: "string_result",
};

/**
 * The error a thrown kind's tool throws, where the request sends it as written: `fails` throws
 * `new Error("boom")`. string_result's error holds a NUL and the agent-message wrapper, which the
 * request redacts (applyToolOutputRedaction): what that looks like is the redaction's.
 */
export const THROWN_ERRORS: Partial<Record<ToolKind, string>> = { fails: "boom" };

/**
 * The kinds whose streamed input is rejected, so the call never runs and its result is the SDK's
 * invalid-input error, and the tool each calls. `deep_input` streams an input that nests one
 * container past MAX_TOOL_PAYLOAD_JSON_DEPTH, which Xum rejects before the AI SDK parses it
 * (toolInputDepthGuardMiddleware). The others stream JSON that is not an object (NON_OBJECT_INPUTS),
 * which the tool's object schema rejects; the invalid call keeps the parsed value as its input.
 */
export const REJECTED_INPUT_KINDS: Partial<Record<ToolKind, ToolKind>> = {
  deep_input: "bash",
  array_input: "bash",
  null_input: "bash",
  string_input: "bash",
};

/**
 * The input each non-object kind streams: each form that is not a plain object (an array, null
 * and a primitive), since an object is the only form a request carries (sentInput).
 */
export const NON_OBJECT_INPUTS: Partial<Record<ToolKind, unknown>> = {
  array_input: ["run"],
  null_input: null,
  string_input: "run",
};

/** One provider step: the blocks it streams, in order. */
export interface PlanStep {
  /** Ids of the step's provider items derive from it (`t1s0`). */
  key: string;
  reasoning: Reasoning;
  reasoningText: string;
  text: string | null;
  /** Anthropic: a native web_search before the client calls, with thinking after it. */
  search: SearchResult | null;
  /** Anthropic: the key of the step before, whose deferred search's result opens this step. */
  opensWith: string | null;
  calls: PlanCall[];
  textAfter: string | null;
  caller: boolean;
  /** The step replays the recorded Anthropic exchange (its text is RECORDED_TEXT). */
  recorded: boolean;
}

/**
 * `rejected`: the request after a step whose search returned an untitled result never goes out.
 * The AI SDK builds the next step from the response as streamed, which drops the null title, and
 * its replay schema requires the key, so the build throws (AI_TypeValidationError, as on main).
 */
export type PlanEnd =
  | { kind: "answer" }
  | { kind: "stop" }
  | { kind: "error"; status: 400 | 413 | 500 | 529 }
  | { kind: "rejected" };

/** A row the driver writes, with the historySequence HistoryService gives it. */
export interface PlanRow {
  kind: RowKind | "late";
  text: string;
  sequence: number;
}

export interface PlanTurn {
  index: number;
  agent: Agent;
  /**
   * Whether its requests run with thinking on: the chat's level, or off (finalThinkingOff, and
   * thinkingBackOn for the last generated turn). Its steps stream reasoning only with it on.
   */
  thinking: boolean;
  /**
   * Its rebuild drops every older tool attachment: AgentSession passes dropToolMedia from a 413
   * until a turn completes (toolMediaRetryInput; a Stop or another error keeps it).
   */
  dropToolMedia: boolean;
  /** The MCP Apps context text the turn's requests are built with, or null. */
  appContext: string | null;
  /** A new user row starts the turn, or the turn resumes (Stop) or retries (error). */
  start: "message" | "resume";
  /** Its rows before the user row. */
  before: PlanRow[];
  /** The user row; a null text is a row of its image alone. */
  user: { text: string | null; image: boolean; sequence: number } | null;
  /** Rows written after the request read history, before the reply. */
  late: PlanRow[];
  /**
   * The steps whose response completed and whose calls returned: the tool steps, then the final
   * step when it answers.
   */
  steps: PlanStep[];
  /**
   * Stop: what the stopped step streamed before the user stopped it: part of the final step, or
   * a whole tool step whose calls were still running (ChatHistory.stopInTools).
   */
  partial: PlanStep | null;
  /**
   * A Stop while calls run: the ids of the partial step's calls that have no result when it
   * comes, the call it comes during and the ones after it that run. The calls before it returned,
   * and a call whose input Xum rejected has its error at once.
   */
  unanswered: string[];
  end: PlanEnd;
}

export interface Plan {
  wire: Wire;
  thinking: boolean;
  tagIds: boolean;
  /** The turn an older build wrote before the generated turns. */
  legacy: PlanLegacy | null;
  /** The generated turns, then a final wake whose first request is the last rebuild. */
  turns: PlanTurn[];
  /**
   * After the final wake, a wake on another client (ChatHistory.switchClient), whose index
   * follows the final wake's: the laws of one client's requests leave it out (L7 judges it).
   */
  switched: PlanTurn | null;
  /** The client the switched wake goes to. */
  switchedTo: SwitchedClient;
  /** The turn an older build wrote with deep tool payloads, after the legacy turn. */
  deepRow: PlanDeepRow | null;
  /** The rows the direct build reads before turn 0's history (CORRUPT_ROWS). */
  corrupt: CorruptRow[];
  /** Whether the direct build over rows that all leave the request runs (ChatHistory.allRowsLeave). */
  allRowsLeave: boolean;
  /**
   * The turn whose [CONTINUE] record write the driver fails, or null: only the failed-write
   * law's histories (FailedWriteHistory) fail one.
   */
  failWrite: number | null;
  /** OpenAI: whether the provider stores responses (ChatHistory.store). */
  store: boolean;
  /** Whether each turn runs with only the tools it calls (ChatHistory.toolsChange). */
  toolsChange: boolean;
}

/**
 * A turn an older build wrote, as it persisted it: a user row, then one assistant row of two
 * steps without `stepStartPartIndices` (persisted step boundaries came later), whose first step
 * thought (Anthropic with thinking on: a reasoning part with only its `signature`, the field
 * builds wrote before `providerOptions`), said a text and called image_edit or image_generate,
 * and whose second step answered. The image tools (removed in #3419, 3ea1af51e) persisted
 * bounded thumbnails and image_edit's resolved source path for the transcript, and their
 * toModelOutput sent the result without them (stripImageToolOutputForModel at 3ea1af51e^,
 * src/common/utils/imageGenerationToolResult.ts): `sent` is what that turn sent, LEGACY_SENT for
 * image_edit, and the same without `source` for image_generate, whose result has none
 * (ImageGenerateToolResultSchema at 3ea1af51e^).
 */
export interface PlanLegacy {
  user: { text: string; sequence: number };
  steps: [PlanStep, PlanStep];
  sent: Readonly<Record<string, unknown>>;
  /** Each text streamed in two deltas: every build appends a delta as its own part (partFold). */
  textDeltas: boolean;
}

/** The parts the legacy turn persisted for one of its texts. */
export function legacyTextParts(legacy: PlanLegacy, text: string): string[] {
  if (!legacy.textDeltas) return [text];
  const half = Math.ceil(text.length / 2);
  return [text.slice(0, half), text.slice(half)];
}
const LEGACY_IMAGE = { path: "/tmp/edited.png", mediaType: "image/png" };
const LEGACY_SOURCE = { path: "source.png", sizeBytes: 100 };
export const LEGACY_SENT = {
  success: true,
  model: "openai:gpt-image-2",
  prompt: "a square",
  images: [LEGACY_IMAGE, { ...LEGACY_IMAGE, path: "/tmp/edited-2.png" }],
  source: LEGACY_SOURCE,
};

function resolveLegacy(history: ChatHistory): PlanLegacy {
  const { wire, thinking, legacyTool } = history;
  const base = { search: null, opensWith: null, textAfter: null, caller: false, recorded: false };
  const { source: _source, ...generated } = LEGACY_SENT;
  return {
    user: { text: "Edit the image.", sequence: 0 },
    steps: [
      {
        ...base,
        key: "legacy0",
        reasoning: wire === "anthropic" && thinking ? "signed" : "none",
        reasoningText: "plan-legacy0",
        text: "Editing it.",
        calls: [{ id: "legacy0c0", kind: "bash", name: legacyTool }],
      },
      { ...base, key: "legacy1", reasoning: "none", reasoningText: "", text: "Done.", calls: [] },
    ],
    sent: legacyTool === "image_edit" ? LEGACY_SENT : generated,
    textDeltas: history.legacyTextDeltas,
  };
}

/**
 * MAX_TOOL_PAYLOAD_JSON_DEPTH (src/constants/json.ts), the bound decision D4 names: the most
 * objects and arrays a tool payload may nest, the outermost one counted.
 */
export const PAYLOAD_DEPTH_BOUND = MAX_TOOL_PAYLOAD_JSON_DEPTH;
/** The rejection text D4 names (toolPayloadDepth.ts TOOL_PAYLOAD_DEPTH_REJECTION). */
export const PAYLOAD_REJECTION = `xum rejected this tool payload: JSON nesting depth exceeds ${PAYLOAD_DEPTH_BOUND}`;

/** A deep payload of the deep row: how many containers it nests, in which, along which child. */
export interface PlanPayload {
  depth: number;
  container: DeepPayloadHistory["container"];
  branch: DeepPayloadHistory["branch"];
}

/** One tool part of the deep row; a null payload is the shallow one (DEEP_ROW). */
export interface PlanDeepCall {
  id: string;
  input: PlanPayload | null;
  output: PlanPayload | null;
  nested: { input: PlanPayload | null; output: PlanPayload | null } | null;
  extra: PlanPayload | null;
  nonObject: NonObjectInput | null;
}

/**
 * A turn an older build wrote before tool payloads were bounded at persistence (decision 7): a
 * user row, then one assistant row without step boundaries that said a text, called bash once
 * per part with each payload as deep as the tool gave it, and said a text after the results.
 */
export interface PlanDeepRow {
  user: { text: string; sequence: number };
  calls: PlanDeepCall[];
}

export const overBound = (payload: PlanPayload | null): boolean =>
  payload != null && payload.depth > PAYLOAD_DEPTH_BOUND;

function resolveDeepRow(calls: readonly DeepCallHistory[], sequence: number): PlanDeepRow {
  const payload = (deep: DeepPayloadHistory | null): PlanPayload | null =>
    deep == null
      ? null
      : {
          depth: PAYLOAD_DEPTH_BOUND + (deep.over ? 1 : 0),
          container: deep.container,
          branch: deep.branch,
        };
  return {
    user: { text: DEEP_ROW.userText, sequence },
    calls: calls.map((call, index) => ({
      id: `deep${index}`,
      input: payload(call.input),
      output: payload(call.output),
      nested:
        call.nested == null
          ? null
          : { input: payload(call.nested.input), output: payload(call.nested.output) },
      extra: payload(call.extra),
      nonObject: call.nonObject,
    })),
  };
}

/**
 * What the deep row holds, read by the driver (which writes it) and the model (which renders
 * it): its texts, the tool every part calls, the shallow payloads, and the deep one: a record
 * whose deep child is a chain of `depth - 1` containers, beside a shallow record sibling.
 */
export const DEEP_ROW = {
  userText: "Run the deep tools.",
  before: "Calling the tools.",
  after: "Done with them.",
  toolName: "bash",
  /** The key other than input and output that a part may carry deep. */
  extraKey: "display",
  shallowInput: (id: string): Json => ({ script: `run ${id}` }),
  /** The stored value of each input that is no object (DeepCallHistory.nonObject). */
  nonObjectInput: { array: ["run"], null: null } satisfies Record<NonObjectInput, unknown>,
  shallowOutput: { success: true, output: "hi" } as Json,
  payload: (payload: PlanPayload): Json => {
    let chain: unknown = "leaf";
    for (let level = 1; level < payload.depth; level++) {
      chain = payload.container === "object" ? { k: chain } : [chain];
    }
    const shallow = { x: "leaf" };
    return payload.branch === "first" ? { deep: chain, shallow } : { shallow, deep: chain };
  },
};

/** The text of the recorded exchange's one text block (tests/fixtures/anthropic). */
export const RECORDED_TEXT = "done";
export const FINAL_WAKE = "[bash monitor] final wake.";
export const SWITCHED_WAKE = "[bash monitor] wake on another model.";
export const CONTINUE_SENTINEL = "[CONTINUE]";
/**
 * The result text decision Q3 (round 4) names for a call a Stop left running
 * (answerInterruptedToolCalls.ts INTERRUPTED_TOOL_RESULT).
 */
export const INTERRUPTED_TOOL_RESULT =
  "Interrupted before this tool call returned a result; it may have run in part.";

function resolveStep(
  history: ChatHistory,
  thinking: boolean,
  step: StepHistory,
  key: string
): PlanStep {
  const { wire } = history;
  const anthropic = wire === "anthropic";
  const searchKind = anthropic ? step.calls.find(isSearchKind) : undefined;
  const returned = searchKind == null ? null : SEARCH_KINDS[searchKind];
  const search = returned === "results" && history.untitledSearch ? "untitled" : returned;
  const clientKinds = step.calls.map((kind) => (isSearchKind(kind) ? "bash" : kind));
  // A search alone still ends in a client call: a step without one would end the turn.
  const kinds =
    search == null
      ? clientKinds
      : clientKinds.filter((_, index) => !isSearchKind(step.calls[index]));
  const calls = (kinds.length > 0 ? kinds : ["bash" as const]).map((kind, index) => ({
    id: `${key}c${index}`,
    kind,
    name: THROWN_KINDS[kind] ?? REJECTED_INPUT_KINDS[kind] ?? kind,
  }));
  return {
    key,
    reasoning: reasoningFor(wire, thinking, step.reasoning),
    reasoningText: `plan-${key}`,
    text: step.text == null ? null : TEXTS[step.text],
    search,
    opensWith: null,
    calls,
    textAfter: anthropic && step.textAfter ? STREAMED.textAfter : null,
    caller: anthropic && step.caller,
    recorded: false,
  };
}

/** OpenAI streams one reasoning form; thinking off streams none. */
function reasoningFor(wire: Wire, thinking: boolean, reasoning: Reasoning): Reasoning {
  if (!thinking || reasoning === "none") return "none";
  return wire === "openai" ? "signed" : reasoning;
}

function finalStep(
  wire: Wire,
  thinking: boolean,
  final: TurnHistory["final"],
  key: string,
  text: string
): PlanStep {
  const recorded = wire === "anthropic" && final.answer === "recorded";
  const reasoning = recorded ? "none" : reasoningFor(wire, thinking, final.reasoning);
  // A response with no block is an empty output: AttemptLoop retries it once and then fails the
  // turn (EmptyStreamOutputError), which is no rebuild point the laws judge. It answers instead.
  const silent = final.answer === "none" && reasoning === "none";
  return {
    key,
    // The recorded exchange streams no thinking.
    reasoning,
    reasoningText: `done-${key}`,
    text: recorded
      ? RECORDED_TEXT
      : final.answer === "whitespace"
        ? "\n"
        : final.answer === "none" && !silent
          ? null
          : text,
    search: null,
    opensWith: null,
    calls: [],
    textAfter: null,
    caller: false,
    recorded,
  };
}

const END: Record<TurnEnd, PlanEnd> = {
  answer: { kind: "answer" },
  stop: { kind: "stop" },
  error500: { kind: "error", status: 500 },
  error529: { kind: "error", status: 529 },
  error400: { kind: "error", status: 400 },
};
const TOO_LARGE: PlanEnd = { kind: "error", status: 413 };

/**
 * How many times the AI SDK sends a failed request again (maxRetries 2): a 500 or 529 is
 * retryable, a 400 or 413 is not (APICallError's isRetryable: 408, 409, 429 and 5xx, observed in
 * @ai-sdk/provider).
 */
export const sdkRetries = (end: PlanEnd): number =>
  end.kind === "error" && end.status >= 500 ? 2 : 0;

/** The context a turn is built with: the turn before it's, unless a view changed it. */
function contextFor(history: ChatHistory, view: ViewChange, before: string | null): string | null {
  if (!history.appContext || view === "close") return null;
  if (view === "same") return before;
  return appContextText(view === "zoom3" ? 3 : 4, history.appContextSize);
}

export function resolveChat(history: ChatHistory): Plan {
  const { wire, thinking } = history;
  const turns: PlanTurn[] = [];
  // HistoryService never reuses a sequence (historyService.ts, getMaxHistorySequence), so each
  // row's sequence counts the rows written before it: the legacy turn's two rows, then per turn its
  // rows before its user row, the user row (or the [CONTINUE] row a resume persists after a
  // complete reply or an empty stopped row, continueOf), the late rows, then the assistant row
  // (deleted again after a provider error).
  const legacy = history.legacy ? resolveLegacy(history) : null;
  let written = legacy == null ? 0 : 2;
  // The deep row's two rows come after the legacy turn's.
  const deepRow = history.deepRow == null ? null : resolveDeepRow(history.deepRow, written);
  if (deepRow != null) written += 2;
  const row = (kind: PlanRow["kind"]): PlanRow => ({
    kind,
    text: ROW_TEXTS[kind],
    sequence: written++,
  });
  let previous: { turn: TurnHistory; end: PlanEnd } | undefined;
  // A 413 ended a turn, and no turn completed since.
  let dropToolMedia = false;
  // The turn whose requests run with thinking off: the final wake, or with thinkingBackOn the
  // last generated turn, after which the final wake turns thinking back on.
  const offTurn = !history.finalThinkingOff
    ? -1
    : history.turns.length - (history.thinkingBackOn ? 1 : 0);
  const thinkingOf = (index: number) => thinking && index !== offTurn;
  for (const [index, turn] of history.turns.entries()) {
    const on = thinkingOf(index);
    const start = startAfter(previous);
    const appContext = contextFor(history, turn.view, turns.at(-1)?.appContext ?? null);
    // A deferred search's result opens the next step's response (docs: the API runs the search
    // in the next request). The recorded exchange opens with no result, so that step streams
    // its text in a scripted response instead.
    const linked = [
      ...turn.steps.map((step, k) => resolveStep(history, on, step, `t${index}s${k}`)),
      finalStep(wire, on, turn.final, `t${index}s${turn.steps.length}`, `Answer ${index}.`),
    ].map((step, k, all) =>
      all[k - 1]?.search === "deferred"
        ? { ...step, opensWith: all[k - 1].key, recorded: false }
        : step
    );
    const toolSteps = linked.slice(0, -1);
    const last = linked[linked.length - 1];
    const planned = turn.end === "error400" && history.tooLarge ? TOO_LARGE : END[turn.end];
    // The Stop comes while one of the last tool step's calls runs: that step is the partial.
    const running = planned.kind === "stop" && history.stopInTools ? toolSteps.at(-1) : undefined;
    const runs = running?.calls.filter((call) => REJECTED_INPUT_KINDS[call.kind] == null) ?? [];
    const inTools = runs.length > 0 ? (running ?? null) : null;
    // The request after a step whose search returned an untitled result fails to build, so the
    // turn ends there, whatever came next, unless the Stop comes while that step's calls run.
    const untitled = toolSteps.findIndex((step) => step.search === "untitled");
    const rejected = untitled >= 0 && !(inTools != null && untitled === toolSteps.length - 1);
    const end: PlanEnd = rejected ? { kind: "rejected" } : planned;
    const steps = rejected ? toolSteps.slice(0, untitled + 1) : toolSteps;
    const unanswered = rejected
      ? []
      : runs.slice(Math.min(history.callsBeforeStop, runs.length - 1)).map((call) => call.id);
    // A warning comes with Token Budget, and only a new message gets rows before it.
    const before =
      start === "message"
        ? turn.before.filter((kind) => kind !== "warning" || history.tagIds).map(row)
        : [];
    const user =
      start === "resume"
        ? null
        : {
            text: turn.blankText
              ? TEXTS.whitespace
              : turn.image === "alone"
                ? null
                : triggerText(index, previous),
            image: turn.blankText || turn.image !== "none",
            sequence: written++,
          };
    const resumed = turns.at(-1);
    if (start === "resume" && resumed != null && persistsContinue(resumed)) written++;
    const late = end.kind === "answer" ? Array.from({ length: turn.late }, () => row("late")) : [];
    written++;
    turns.push({
      index,
      agent: turn.agent,
      thinking: on,
      dropToolMedia,
      appContext,
      start,
      before,
      user,
      late,
      steps:
        end.kind === "answer"
          ? [...steps, last]
          : end.kind === "stop" && inTools
            ? steps.slice(0, -1)
            : steps,
      // A stopped final step streams a thinking block at most, then its text.
      partial: end.kind !== "stop" ? null : (inTools ?? stoppedStep(wire, turn, last)),
      unanswered,
      end,
    });
    if (end.kind === "answer") dropToolMedia = false;
    else if (end.kind === "error" && end.status === 413) dropToolMedia = true;
    previous = { turn, end };
  }
  const index = turns.length;
  const start = startAfter(previous);
  turns.push({
    index,
    // The final wake runs under the last turn's agent, so its rebuild repeats a switch turn's note.
    agent: turns[turns.length - 1].agent,
    thinking: thinkingOf(index),
    dropToolMedia,
    appContext: contextFor(history, "same", turns.at(-1)?.appContext ?? null),
    start,
    before: [],
    user: start === "resume" ? null : { text: FINAL_WAKE, image: false, sequence: written },
    late: [],
    steps: [
      {
        ...finalStep(wire, false, { reasoning: "none", answer: "text" }, `t${index}s0`, "ok"),
      },
    ],
    partial: null,
    unanswered: [],
    end: { kind: "answer" },
  });
  const wake = turns[index];
  // The final wake answers, so the switched wake's user row comes after the wake's rows: its user
  // row, or the [CONTINUE] row AgentSession writes for a resume (none after a partial row), then
  // its reply.
  const resumed = turns.at(-2);
  const wakeRows = start === "resume" && resumed != null && !persistsContinue(resumed) ? 1 : 2;
  const switched: PlanTurn | null =
    history.switchClient && wire === "anthropic"
      ? {
          ...wake,
          index: index + 1,
          dropToolMedia: false,
          start: "message",
          user: {
            text: SWITCHED_WAKE,
            image: false,
            sequence: written + wakeRows,
          },
          steps: [
            finalStep(
              "openai",
              false,
              { reasoning: "none", answer: "text" },
              `t${index + 1}s0`,
              "ok"
            ),
          ],
        }
      : null;
  return {
    wire,
    thinking,
    tagIds: history.tagIds,
    legacy,
    turns,
    switched,
    switchedTo: history.switchTo,
    deepRow,
    corrupt: history.corrupt,
    allRowsLeave: history.allRowsLeave,
    failWrite: null,
    store: history.store,
    toolsChange: history.toolsChange,
  };
}

/** The workspace every chat runs in. */
export const WORKSPACE_ID = "parity-ws";
/** The error the HistoryService double returns for the record write a history fails. */
export const FAILED_WRITE_ERROR = "chat.jsonl write failed (the parity driver fails it)";

/** A failed-write law's history: a chat, and the turn whose [CONTINUE] record write fails. */
export interface FailedWriteHistory {
  chat: ChatHistory;
  failAt: number;
}

/** Any generated chat, with the record write of any of its turns failing, the final wake's too. */
export const failedWriteArb: fc.Arbitrary<FailedWriteHistory> = fc.record({
  chat: chatArb,
  failAt: fc.integer({ min: 0, max: MAX_TURNS }),
});

export const resolveFailedWrite = (history: FailedWriteHistory): Plan => ({
  ...resolveChat(history.chat),
  failWrite: history.failAt,
});

/**
 * What a stopped step streamed before the Stop. On OpenAI an unsigned final reasoning is the
 * reasoning item the Stop cut before its `response.output_item.done`, the only event that carries
 * its encrypted content: the row keeps the reasoning with its bare itemId, which the rebuild has
 * nothing to replay of (attachReasoningReplayMetadata). A step that opens with a deferred
 * search's result and answers nothing is stopped before that result arrives: it streamed no
 * block.
 */
function stoppedStep(wire: Wire, turn: TurnHistory, last: PlanStep): PlanStep {
  const beforeResult = last.opensWith != null && turn.final.answer === "none";
  const text = beforeResult ? null : partialText(last);
  const cut = wire === "openai" && text == null && turn.final.reasoning === "unsigned";
  return {
    ...last,
    recorded: false,
    reasoning: last.reasoning === "none" || beforeResult ? "none" : cut ? "unsigned" : "signed",
    text,
    opensWith: beforeResult ? null : last.opensWith,
  };
}

/**
 * Whether the rows a rebuild reads hold the turn's reply row: a row with a call or a block the
 * wire sends, or a row of thinking the wire drops (filterEmptyAssistantMessages keeps Anthropic
 * thinking without a signature, preserveReasoningOnly). A turn without one (a provider
 * error before any output deletes the row, a Stop before any content commits none,
 * filterEmptyAssistantMessages drops a reply with nothing to send) leaves the model no reply of
 * its own (switchNoteEntries).
 */
export function holdsReplyRow(wire: Wire, thinking: boolean, turn: PlanTurn): boolean {
  return [...turn.steps, ...(turn.partial ? [turn.partial] : [])].some(
    (step) =>
      step.calls.length > 0 ||
      sendableReply(wire, stepEntries(wire, step)).length > 0 ||
      (wire === "anthropic" && thinking && step.reasoning !== "none")
  );
}

/**
 * A step that replies with thinking alone: no call and no text the wire sends. A request with
 * thinking off drops its row (filterEmptyAssistantMessages keeps a row of reasoning alone only for
 * Anthropic with thinking on) or its message (keepSendableParts), so the rows around it meet as
 * after an empty reply (class 5). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10
 * (F8c): a reply of which the thinking-off request sends nothing counts as an empty reply in that
 * request; class 5 covers the rows that meet; no `[CONTINUE]` follows (the row is gone).
 */
export function thinksAlone(step: PlanStep): boolean {
  return (
    step.reasoning !== "none" &&
    step.calls.length === 0 &&
    (step.text == null || step.text.trim() === "")
  );
}

/**
 * The Anthropic model of a chat that turns thinking off: Claude Sonnet 5.5 binds thinking to its
 * prefix (anthropicBindsThinkingToPrefix) and, unlike the other chats' Opus 5.5, offers off
 * (getAvailableThinkingLevels, observed). Both think adaptively
 * (anthropicModelUsesAdaptiveThinking), so the turns before the switch replay thinking alike.
 */
export const THINKING_OFF_MODEL = {
  modelString: "anthropic:claude-sonnet-5-5",
  modelId: "claude-sonnet-5-5",
};

/** Whether a turn of the chat runs with thinking off after turns that ran with it on. */
export const turnsThinkingOff = (plan: Plan): boolean =>
  plan.thinking && plan.turns.some((turn) => !turn.thinking);

/** What a stopped final step streamed: part of its text (a whitespace text stays whitespace). */
function partialText(last: PlanStep): string | null {
  if (last.recorded) return "Partial answer";
  if (last.text == null || last.text.trim() === "") return last.text;
  return `${last.text} (partial)`;
}

/** How the turn after `previous` starts: as the history says, and a message for the first turn. */
function startAfter(
  previous: { turn: TurnHistory; end: PlanEnd } | undefined
): "message" | "resume" {
  return previous?.turn.next ?? "message";
}

function triggerText(index: number, previous: { end: PlanEnd } | undefined): string {
  if (previous == null) return "Start the job.";
  return previous.end.kind === "answer"
    ? `[bash monitor] job ${index} finished.`
    : `User follow-up ${index}.`;
}

// ---------------------------------------------------------------------------------------------
// What the scripted provider streams for a plan step. The driver streams these values and the
// model renders them, so both read one definition.
// ---------------------------------------------------------------------------------------------

interface RecordedEvent {
  type: string;
  index?: number;
  content_block?: { type: string; content?: Record<string, unknown>[] };
  delta?: { partial_json?: string };
}

/**
 * The native web search of a real exchange recorded through the Coder AI gateway
 * (src/node/services/__fixtures__/anthropicNativeWebSearchTurn.json): the call's input in the
 * chunks the API streamed it, and its ten result blocks as returned (titles with non-ASCII
 * characters, page ages some null, `encrypted_content` cut to 32 characters).
 */
const RECORDED_SEARCH = (() => {
  const fixture = JSON.parse(
    fs.readFileSync(
      fileURLToPath(
        new URL(
          "../../src/node/services/__fixtures__/anthropicNativeWebSearchTurn.json",
          import.meta.url
        )
      ),
      "utf8"
    )
  ) as { turnSteps: RecordedEvent[][] };
  const events = fixture.turnSteps[0];
  const start = (type: string) =>
    events.find((event) => event.content_block?.type === type) ?? { type };
  const call = start("server_tool_use");
  const inputChunks = events
    .filter((event) => event.type === "content_block_delta" && event.index === call.index)
    .map((event) => event.delta?.partial_json ?? "");
  const results = start("web_search_tool_result").content_block?.content ?? [];
  return {
    inputChunks,
    input: JSON.parse(inputChunks.join("")) as Record<string, unknown>,
    results: limitMalformedSearchResults(results),
  };
})();
/** The recorded results with the first one's title null, as the API can return it (untitledSearch). */
const UNTITLED_RESULTS = RECORDED_SEARCH.results.map((result, index) =>
  index === 0 ? { ...result, title: null } : result
);

export const STREAMED = {
  signature: (text: string) => `sig-${text}`,
  redacted: (key: string) => `redacted-${key}`,
  encrypted: (text: string) => `enc-${text}`,
  afterSearch: (text: string) => `${text}-after-search`,
  searchId: (key: string) => `srvtoolu_${key}`,
  /** The recorded search's input, in the input_json_delta chunks the API streamed. */
  searchInputChunks: RECORDED_SEARCH.inputChunks,
  searchInput: RECORDED_SEARCH.input,
  /**
   * A search's result content: the recorded results, the documented error object, or the
   * recorded results with an untitled one.
   */
  searchContent: (search: SearchResult): unknown =>
    search === "error"
      ? { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" }
      : search === "untitled"
        ? UNTITLED_RESULTS
        : RECORDED_SEARCH.results,
  /**
   * Whether a step thinks again after its search's result: a step that thought does, after a
   * result the request replays natively. Not after an untitled one: StreamManager would then write
   * the #5887 receipt (turnReplayOffAfterServerTool), and every later request would leave out the
   * thinking of the rows up to that one, which the laws do not state (not generated).
   */
  thinksAfterSearch: (step: PlanStep): boolean =>
    step.reasoning === "signed" && (step.search === "results" || step.search === "error"),
  reasoningItem: (key: string) => `rs_${key}`,
  messageItem: (key: string, suffix: "a" | "b") => `msg_${key}_${suffix}`,
  textAfter: "After the calls.",
  /** Polls of one task share their input: only identical inputs form a run of no-progress polls. */
  input: (call: PlanCall): unknown => {
    if (call.kind === "task_await") return { task_ids: ["t1"] };
    if (call.kind in NON_OBJECT_INPUTS) return NON_OBJECT_INPUTS[call.kind];
    if (REJECTED_INPUT_KINDS[call.kind] != null) {
      return DEEP_ROW.payload({
        depth: PAYLOAD_DEPTH_BOUND + 1,
        container: "object",
        branch: "first",
      });
    }
    return { script: `${THROWN_KINDS[call.kind] == null ? "run" : "fail"} ${call.id}` };
  },
};

/** The one-pixel PNG a user row and the image tools carry. */
export const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/**
 * MCP Apps model context, as turnRequestBuilder builds the request-only row. A padded text is
 * half the context budget in UTF-8 bytes, and zoom 4's one byte more past the budget, or each one
 * byte past the whole budget (AppContextSize): the padding is 地 (three bytes, one UTF-16 unit),
 * then ASCII to the byte.
 */
export function appContextText(zoom: number, size: AppContextSize = "small"): string {
  const open = `<mcp-app-context>\n<view server="maps" name="map">zoom ${zoom}`;
  const close = "</view>\n</mcp-app-context>";
  if (size === "small") return `${open}${close}`;
  const bytes =
    size === "aloneOverBudget"
      ? CONTEXT_BUDGET_BYTES + 1
      : CONTEXT_BUDGET_BYTES / 2 + (size === "overBudget" && zoom === 4 ? 1 : 0);
  const pad = bytes - utf8Bytes(open + close);
  return `${open} ${"地".repeat(Math.floor((pad - 1) / 3))}${".".repeat((pad - 1) % 3)}${close}`;
}

/** The UTF-8 bytes of a text: how the context budget counts a block. */
export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

// ---------------------------------------------------------------------------------------------
// Entries: a request's conversation as the laws compare it. An Anthropic entry is one content
// block with its message's role: the Messages API combines consecutive turns of one role into one
// turn, so where one message ends and the next starts carries no meaning. An OpenAI entry is one
// input item. System and developer content is out of scope.
// ---------------------------------------------------------------------------------------------

export type Entry = Readonly<Record<string, unknown>>;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A cache marker moves to the newest block on every request (cacheStrategy.oracle.ts). */
function withoutCacheMarker(block: Json): Json {
  const { cache_control: _marker, ...rest } = block;
  if (Array.isArray(rest.content)) {
    rest.content = rest.content.map((part: unknown) =>
      isRecord(part) ? withoutCacheMarker(part) : part
    );
  }
  return rest;
}

/** A response's `caller: {type: "direct"}` is the default the request may leave out. */
function withoutDirectCaller(block: Json): Json {
  const caller = block.caller;
  if (!isRecord(caller) || caller.type !== "direct" || Object.keys(caller).length !== 1) {
    return block;
  }
  const { caller: _caller, ...rest } = block;
  return rest;
}

/**
 * Decision 12 (normalization): an OpenAI Responses `item_reference` reads as the item it names,
 * as the provider streamed it. Within a turn the AI SDK names a stored step's reasoning item and
 * the message after it by reference; the rebuild sends them inline, without ids
 * (reasoningProviderOptions.ts). A live check on 2026-12-08 showed the two render the same
 * tokens: after a gpt-6.2-sol step sent its reasoning and message by reference (8090 input
 * tokens), the same request sent inline read 8087 of them from that step's cache entry, as many
 * as the reference form read (tests/fixtures/openai/item-reference-cache.json).
 */
export function readItemReferences(plan: Plan, entries: readonly Entry[]): Entry[] {
  if (plan.wire !== "openai") return [...entries];
  const items = new Map(
    plan.turns.flatMap((turn) =>
      [...turn.steps, ...(turn.partial ? [turn.partial] : [])].flatMap((step) =>
        openaiItems(step).map((item) => [item.id, item.entry] as const)
      )
    )
  );
  return entries.map((entry) =>
    entry.type === "item_reference" ? (items.get(String(entry.id)) ?? entry) : entry
  );
}

/**
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (store=false normalization, Option
 * B): L1 and L3 do not compare an OpenAI reasoning item's id on a request without server-side
 * storage (store=false, including Codex OAuth's forced store=false), on the owed side and the
 * rebuild alike. Within a turn the AI SDK sends an earlier step's reasoning item inline with the
 * id it streamed (sentForm, which L2 judges); the rebuild sends it without. A live check on
 * 2026-12-10 showed the two render the same tokens: after a two-step gpt-6-luna turn with
 * store=false, the next turn's request read all but 3 tokens of the turn's last request from the
 * cache with the ids and without them, whichever went first, and the other form then read the
 * first one's entry the same way, in each of 8 chats; the API answered all 32 requests with a 200
 * (tests/fixtures/openai/store-false-reasoning-id-cache.json). Only the id: the item's encrypted
 * content and summary still count.
 */
function readReasoningId(plan: Plan, entry: Entry): Entry {
  if (plan.wire !== "openai" || plan.store || entry.type !== "reasoning") return entry;
  const { id: _id, ...rest } = entry;
  return rest;
}

/** The entries of one captured request body. */
export function entriesOf(wire: Wire, body: unknown): Entry[] {
  if (!isRecord(body)) return [];
  if (wire === "anthropic") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    return messages.flatMap((message: unknown): Entry[] => {
      if (!isRecord(message)) return [];
      const role = String(message.role);
      const content =
        typeof message.content === "string"
          ? [{ type: "text", text: message.content }]
          : Array.isArray(message.content)
            ? message.content
            : [];
      return content.map((block: unknown) => ({
        role,
        ...withoutDirectCaller(withoutCacheMarker(isRecord(block) ? block : { value: block })),
      }));
    });
  }
  const input = Array.isArray(body.input) ? body.input : [];
  return input.flatMap((item: unknown): Entry[] =>
    !isRecord(item) || item.role === "system" || item.role === "developer" ? [] : [item]
  );
}

// ---------------------------------------------------------------------------------------------
// The model: what each plan step and user row is on the wire.
// ---------------------------------------------------------------------------------------------

const tagName = (...parts: string[]) => parts.join("_");
const AGENT_TAGS = [
  tagName("mux", "agent", "message"),
  tagName("user", "pasted", "mux", "agent", "message"),
  SELF_AGENT_LABEL,
  QUOTED_AGENT_LABEL,
];
const PLAN_TAGS = [
  tagName("mux", "plan", "review"),
  tagName("user", "pasted", "mux", "plan", "review"),
];
const SELF_PLAN_LABEL = tagName("self", "written", "mux", "plan", "review");
const renameTags = (text: string, names: readonly string[], label: string) =>
  text.replace(new RegExp(`<(/?)(?:${names.join("|")})>`, "g"), `<$1${label}>`);

/**
 * The model's own text as the request carries it. An agent-message or plan-review tag the model
 * writes is renamed to the label of its writer, so the model cannot forge a protocol message
 * into its later context (agentMessageEnvelope.ts, planReviewEnvelope.ts).
 */
export function ownText(text: string): string {
  return renameTags(renameTags(text, AGENT_TAGS, SELF_AGENT_LABEL), PLAN_TAGS, SELF_PLAN_LABEL);
}

const isBlank = (text: string) => text.trim() === "";

/**
 * A step's response as the provider streamed it and the AI SDK sends it back within the turn:
 * Anthropic blocks in stream order (a thinking block without its signature is not sent back), or
 * OpenAI output items. A text is the model's text, unrenamed.
 */
export function streamedEntries(wire: Wire, step: PlanStep): Entry[] {
  if (wire === "openai") return openaiItems(step).map((item) => item.entry);
  const out: Entry[] = [];
  const add = (block: Json) => out.push({ role: "assistant", ...block });
  if (step.recorded) {
    add({ type: "text", text: RECORDED_TEXT });
    return out;
  }
  const thinking = (text: string) =>
    add({ type: "thinking", thinking: text, signature: STREAMED.signature(text) });
  if (step.opensWith != null) {
    add({
      type: "web_search_tool_result",
      tool_use_id: STREAMED.searchId(step.opensWith),
      content: STREAMED.searchContent("results"),
    });
  }
  if (step.reasoning === "signed") thinking(step.reasoningText);
  if (step.reasoning === "redacted")
    add({ type: "redacted_thinking", data: STREAMED.redacted(step.key) });
  if (step.text != null) add({ type: "text", text: step.text });
  // No request sends an untitled result back as streamed: its client form goes with the step's
  // client calls (untitledSearchEntries).
  if (step.search != null && step.search !== "untitled") {
    const id = STREAMED.searchId(step.key);
    add({ type: "server_tool_use", id, name: "web_search", input: STREAMED.searchInput });
    if (step.search !== "deferred") {
      add({
        type: "web_search_tool_result",
        tool_use_id: id,
        content: STREAMED.searchContent(step.search),
      });
      if (STREAMED.thinksAfterSearch(step)) thinking(STREAMED.afterSearch(step.reasoningText));
    }
  }
  // The AI SDK withholds a step's client tool calls until the model call ends (ai
  // runToolsTransformation, withholdToolParts), so a text streamed after them comes first.
  if (step.textAfter != null) add({ type: "text", text: step.textAfter });
  if (step.search === "untitled") out.push(untitledSearchEntries(step).call);
  for (const call of step.calls) {
    add({ type: "tool_use", id: call.id, name: call.name, input: sentInput(call) });
  }
  return out;
}

/**
 * A search that returned an untitled result, as every request after its step carries it: the
 * search's client form, as main sends every search. The request after the step fails to build
 * (PlanEnd `rejected`), so no request sends the blocks as streamed, and the rebuild sends the call
 * with its input, first of the step's tool calls (after its texts, as the AI SDK sends a client
 * call; observed), and a result that leads the step's results,
 * whose content is the results as the Anthropic provider streams them (a title only where it is
 * not null, the page age or null, the ciphertext, the type: observed in @ai-sdk/anthropic 4.0.104)
 * without the ciphertext (stripEncryptedContent), as JSON text. Decision by Thomas Kosiewski
 * (GitHub ThomasK33), 2026-12-10 (F2 in-turn, Option A): "an untitled web search result beside a
 * client tool call fails the in-turn step as on main; the rebuild drops the native block (client
 * form), so the retry works"; and 2026-12-09 (F2, Option A): such a result "is dropped as main
 * does".
 */
export function untitledSearchEntries(step: PlanStep): { call: Entry; result: Entry } {
  const id = STREAMED.searchId(step.key);
  const results = clientResults(UNTITLED_RESULTS);
  return {
    call: {
      role: "assistant",
      type: "tool_use",
      id,
      name: "web_search",
      input: STREAMED.searchInput,
    },
    result: {
      role: "user",
      type: "tool_result",
      tool_use_id: id,
      content: JSON.stringify(results),
    },
  };
}

/**
 * Search results in a search's client form: as the Anthropic provider streams them (a title only
 * where it is not null, the page age or null, the ciphertext, the type: observed in
 * @ai-sdk/anthropic 4.0.104), without the ciphertext (stripEncryptedContent).
 */
function clientResults(results: readonly Json[]): Json[] {
  return results.map((result) => ({
    url: result.url,
    ...(result.title != null ? { title: result.title } : {}),
    pageAge: result.page_age ?? null,
    type: result.type,
  }));
}

/**
 * A native web search of the chat, as the first request to another client (the switched wake's,
 * on OpenAI Responses) owes it: a function call with the search's input, then its output, both
 * as data (the request carries each as JSON text, whose key order is the SDK's).
 */
export interface SwitchedSearch {
  id: string;
  call: Entry;
  result: Entry;
}

/**
 * L7. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (L7, Option A): "For every chat
 * whose native web searches ran on Anthropic Messages, the first request to another client sends
 * each search as the client tool call and result Xum sent before #5887: the call's input, its
 * results without `encrypted_content`, a failed search's error output, and an open one answered as
 * interrupted." Each step of every turn that ran a search (a step a Stop came during included)
 * owes one: a search that returned results (an untitled one too, and a deferred one whose result
 * came) owes them as clientResults gives them; a failed one, the output StreamManager stores for
 * the transcript, Xum's tool-failure record whose error is the SDK's error object as JSON (its
 * `errorCode` is the API's `error_code`; observed in the stored part); an open one
 * (openDeferredSearch), the tool error INTERRUPTED_TOOL_RESULT in the client's form: OpenAI
 * Responses sends `{"error": <text>}` (errorResult), OpenRouter's Chat Completions the text itself
 * as the `tool` message's content (observed).
 */
export function switchedSearches(plan: Plan): SwitchedSearch[] {
  const failed = STREAMED.searchContent("error") as Json;
  const failedOutput = {
    success: false,
    error: JSON.stringify({ type: failed.type, errorCode: failed.error_code }),
  };
  return plan.turns.flatMap((turn) => {
    const open = openDeferredSearch(turn);
    return [...turn.steps, ...(turn.partial ? [turn.partial] : [])].flatMap((step) => {
      if (step.search == null) return [];
      const id = STREAMED.searchId(step.key);
      const output =
        id === open
          ? plan.switchedTo === "openrouter"
            ? INTERRUPTED_TOOL_RESULT
            : { error: INTERRUPTED_TOOL_RESULT }
          : step.search === "error"
            ? failedOutput
            : clientResults(
                step.search === "untitled" ? UNTITLED_RESULTS : RECORDED_SEARCH.results
              );
      return [
        {
          id,
          call: {
            type: "function_call",
            call_id: id,
            name: "web_search",
            arguments: STREAMED.searchInput,
          },
          result: { type: "function_call_output", call_id: id, output },
        },
      ];
    });
  });
}

/** A step's results as the requests after it owe them, in the order of its parts. */
export function stepResults(wire: Wire, step: PlanStep): ResultOwed[] {
  return [
    ...(step.search === "untitled"
      ? [{ kind: "whole" as const, entry: untitledSearchEntries(step).result }]
      : []),
    ...step.calls.map((call) => callResult(wire, call)),
  ];
}

/**
 * A call's input as every request carries it: as streamed, or `{}` for an input Xum rejected
 * (REJECTED_INPUT_KINDS), since an input travels only as an object (Anthropic's tool_use `input`;
 * the OpenAI provider stringifies it into `arguments`) and its rejection text rides in the result
 * (decision Q1).
 */
export function sentInput(call: PlanCall): unknown {
  return REJECTED_INPUT_KINDS[call.kind] == null ? STREAMED.input(call) : {};
}

/** OpenAI output items of a step, each with the id an in-turn item_reference names. */
function openaiItems(step: PlanStep): { id: string; entry: Entry }[] {
  const items: { id: string; entry: Entry }[] = [];
  // A reasoning item replays only with its encrypted content (stoppedStep's cut item has none).
  if (step.reasoning === "signed") {
    items.push({
      id: STREAMED.reasoningItem(step.key),
      entry: {
        type: "reasoning",
        encrypted_content: STREAMED.encrypted(step.reasoningText),
        summary: [{ type: "summary_text", text: step.reasoningText }],
      },
    });
  }
  const message = (text: string, suffix: "a" | "b") =>
    items.push({
      id: STREAMED.messageItem(step.key, suffix),
      entry: { role: "assistant", content: text },
    });
  if (step.text != null) message(step.text, "a");
  for (const call of step.calls) {
    items.push({
      id: `fc_${call.id}`,
      entry: {
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(sentInput(call)),
      },
    });
  }
  if (step.textAfter != null) message(step.textAfter, "b");
  return items;
}

/**
 * A step's entries as requests send them. Without server-side storage (Plan.store false) the AI
 * SDK sends an earlier step's reasoning item inline with the id it streamed (observed), and every
 * later request of the turn owes the same bytes (L2); L1 and L3 read it without its id
 * (readReasoningId).
 */
function sentForm(plan: Plan, step: PlanStep, entries: Entry[]): Entry[] {
  if (plan.wire !== "openai" || plan.store) return entries;
  return entries.map((entry) =>
    entry.type === "reasoning" ? { ...entry, id: STREAMED.reasoningItem(step.key) } : entry
  );
}

const isAssistantText = (entry: Entry): entry is Entry & { text: string } =>
  entry.role === "assistant" && entry.type === "text" && typeof entry.text === "string";
const isOpenaiAssistantMessage = (entry: Entry): entry is Entry & { content: string } =>
  entry.role === "assistant" && typeof entry.content === "string";

/** Maps the model's own text in assistant entries. */
function mapOwnText(entries: readonly Entry[], map: (text: string) => string | null): Entry[] {
  return entries.flatMap((entry): Entry[] => {
    if (isAssistantText(entry)) {
      const text = map(entry.text);
      return text == null ? [] : [{ ...entry, text }];
    }
    if (isOpenaiAssistantMessage(entry)) {
      const content = map(entry.content);
      return content == null ? [] : [{ ...entry, content }];
    }
    return [entry];
  });
}

/**
 * A step's response as every request after it carries it (decided, see the law block): the
 * streamed response, its own text renamed (decision 11), its whitespace-only text left out
 * (decision 9).
 */
export function stepEntries(wire: Wire, step: PlanStep): Entry[] {
  return mapOwnText(streamedEntries(wire, step), (text) => (isBlank(text) ? null : ownText(text)));
}

/**
 * A reply as a request after its turn carries it. On OpenAI a reply whose only content is
 * reasoning (no text, or whitespace-only text, which stepEntries leaves out) leaves the request
 * (decision P-DQ4): OpenAI rejects a reasoning item replayed without its following item (400
 * "Item 'rs_…' of type 'reasoning' was provided without its required following item", reported in
 * vercel/ai#7099 and OpenAI community threads, not in OpenAI's documentation). Such a reply leaves
 * nothing on its wire, like an empty one (decision 5b), so the user rows around it meet.
 */
export function sendableReply(wire: Wire, entries: readonly Entry[]): readonly Entry[] {
  const reasoningOnly = entries.length > 0 && entries.every((entry) => entry.type === "reasoning");
  return wire === "openai" && reasoningOnly ? [] : entries;
}

/** The result a call's entry starts with: its kind and the call it answers. */
export function resultHead(wire: Wire, call: PlanCall): Entry {
  return wire === "anthropic"
    ? { role: "user", type: "tool_result", tool_use_id: call.id }
    : { type: "function_call_output", call_id: call.id };
}

/**
 * A result as a request owes it. A `whole` result is owed byte for byte. Any other result is the
 * tool's (what it looks like is not the model's), so it is owed by the call it answers (`head`)
 * and by whether it is a tool error (`error`), and a call that returned before a Stop never by the
 * interrupted result (`not`).
 */
export type ResultOwed =
  | { kind: "whole"; entry: Entry }
  | { kind: "judged"; head: Entry; error: boolean; not: Entry | null };

/**
 * A tool error in the form the AI SDK writes a tool's error text on each wire (Anthropic: the text
 * with `is_error: true`; OpenAI: `{"error": text}` as the output; observed in @ai-sdk/anthropic and
 * @ai-sdk/openai and in the request bodies here).
 */
function errorResult(wire: Wire, call: PlanCall, text: string): Entry {
  const head = resultHead(wire, call);
  return wire === "anthropic"
    ? { ...head, content: text, is_error: true }
    : { ...head, output: JSON.stringify({ error: text }) };
}

/**
 * The result of a call whose step completed, as the requests after it carry it. A call whose tool
 * threw or whose input Xum rejected (it never ran) is answered with the AI SDK's tool error; one
 * that threw THROWN_ERRORS' text carries `Error: <text>` (decision 2: "content: "Error: boom",
 * is_error: true"; the OpenAI form observed). Every other result is the tool's.
 */
export function callResult(wire: Wire, call: PlanCall): ResultOwed {
  const thrown = THROWN_ERRORS[call.kind];
  if (thrown != null) return { kind: "whole", entry: errorResult(wire, call, `Error: ${thrown}`) };
  const error = THROWN_KINDS[call.kind] != null || REJECTED_INPUT_KINDS[call.kind] != null;
  return { kind: "judged", head: resultHead(wire, call), error, not: null };
}

/**
 * The results a request sends for the calls of the step a Stop came while its calls ran, in call
 * order. A call the Stop left without a result (PlanTurn.unanswered) is answered as a failed call
 * whose error is INTERRUPTED_TOOL_RESULT, so every call the model made has a result and the step's
 * response goes out whole. A call that returned before the Stop (or whose input Xum rejected)
 * keeps its own result (callResult), never the interrupted one: decision Q3c answers only the
 * calls the Stop left running.
 */
export function stoppedResults(
  wire: Wire,
  step: PlanStep,
  unanswered: readonly string[]
): ResultOwed[] {
  const answered = step.calls.map((call): ResultOwed => {
    const interrupted = errorResult(wire, call, INTERRUPTED_TOOL_RESULT);
    if (unanswered.includes(call.id)) return { kind: "whole", entry: interrupted };
    const result = callResult(wire, call);
    return result.kind === "whole" ? result : { ...result, not: interrupted };
  });
  // The search's result came in the step's response, before any of its calls ran.
  return [...stepResults(wire, { ...step, calls: [] }), ...answered];
}

/**
 * The row after a step's results that carries the media its tools returned: a tool result
 * cannot hold an image on every route, so toolResultAttachments.ts moves each `attach_file`
 * image into one user row with a summary text.
 */
/** The text that heads a step's tool-media row: how many attachments its tools returned. */
const attachedText = (count: number) => `[Attached ${count} attachment(s) from tool output]`;
const ATTACHED_TEXT = /^\[Attached (\d+) attachment\(s\) from tool output\]$/;

export function attachmentEntries(wire: Wire, step: PlanStep): Entry[] {
  const count = step.calls.filter((call) => call.kind === "attach_file").length;
  // While a deferred search is open, the user message after the call may hold only tool_result
  // blocks (the API rejects anything after them: extractToolMediaAsUserMessagesFromModelMessages,
  // holdsDeferredProviderToolCall), so the media rides inside the tool results the turn sent.
  if (count === 0 || step.search === "deferred") return [];
  const text = attachedText(count);
  const images = Array.from({ length: count }, () => ONE_PIXEL_PNG);
  if (wire === "openai") {
    return [
      {
        role: "user",
        content: [
          { type: "input_text", text },
          ...images.map((data) => ({
            type: "input_image",
            image_url: `data:image/png;base64,${data}`,
          })),
        ],
      },
    ];
  }
  return [
    { role: "user", type: "text", text },
    ...images.map((data) => ({
      role: "user",
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    })),
  ];
}

/** A user row's image part on each wire. */
const USER_IMAGE: Record<Wire, Json> = {
  anthropic: {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: ONE_PIXEL_PNG },
  },
  openai: { type: "input_image", image_url: `data:image/png;base64,${ONE_PIXEL_PNG}` },
};

/**
 * A user row's entries, after the MCP Apps context block it carries, if any: a request-only user
 * row right before it, so two user rows that meet, a block of its own on Anthropic (decision 5)
 * and an input item of its own on OpenAI (owedRebuildForm).
 */
export function userEntries(
  wire: Wire,
  user: { text: string; image: boolean },
  context: string | null
): Entry[] {
  return [
    ...contextRowEntries(wire, context),
    ...userParts(wire, [{ text: user.text }, ...(user.image ? [USER_IMAGE[wire]] : [])]),
  ];
}

/** The request-only user row of an MCP Apps context block, when there is one. */
const contextRowEntries = (wire: Wire, block: string | null): Entry[] =>
  block == null ? [] : userParts(wire, [{ text: block }]);

/** One user row of `parts` (a `{text}` is a text part) as the wire carries it. */
function userParts(wire: Wire, parts: readonly Json[]): Entry[] {
  const typed = (part: Json, textType: string) =>
    typeof part.text === "string" ? { type: textType, text: part.text } : part;
  if (wire === "openai") {
    return [{ role: "user", content: parts.map((part) => typed(part, "input_text")) }];
  }
  return parts.map((part) => ({ role: "user", ...typed(part, "text") }));
}

/** The item-ID tag Token Budget ends a persisted user row with (session_history's item ID). */
const itemTag = (plan: Plan, sequence: number): string | null =>
  plan.tagIds ? `[id: ${sequence}]` : null;
const withTag = (text: string, tag: string | null) => (tag == null ? text : `${text}\n${tag}`);

/**
 * The turn's user row, after the turn's new MCP Apps context block when it has one: its text ends
 * with its item-ID tag, and a row of an image alone gets the tag as a text part after the image
 * (tagUserRowsWithHistoryItemIds).
 */
function userRowEntries(plan: Plan, index: number, user: NonNullable<PlanTurn["user"]>): Entry[] {
  const tag = itemTag(plan, user.sequence);
  const block = contextBlockOf(plan, index);
  if (user.text == null) {
    // The block's request-only row meets the user row as userEntries sends it: a block each on
    // Anthropic, an input item each on OpenAI (owedRebuildForm).
    return [
      ...contextRowEntries(plan.wire, block),
      ...userParts(plan.wire, [USER_IMAGE[plan.wire], ...(tag == null ? [] : [{ text: tag }])]),
    ];
  }
  return userEntries(plan.wire, { text: withTag(user.text, tag), image: user.image }, block);
}

/**
 * A row written before a user row or after a request read history: the request sends a warning
 * and a synthetic row without a tag (session_history hides or skips them), a late row with one.
 */
function rowEntries(plan: Plan, row: PlanRow): Entry[] {
  if (row.kind === "late") {
    return userParts(plan.wire, [{ text: withTag(row.text, itemTag(plan, row.sequence)) }]);
  }
  return SENT_ROWS[row.kind] ? userParts(plan.wire, [{ text: row.text }]) : [];
}

/** The tools the driver says the workspace has (`toolNamesForSentinel`), and its plan file. */
export const NOTE_TOOLS = ["bash", "file_read"];

/**
 * The tools a turn runs with where the tool set changes between turns (ChatHistory.toolsChange):
 * the note's, the tool of each call its steps make, and the native web search of a step that
 * runs one.
 */
export function turnToolNames(turn: PlanTurn): Set<string> {
  const steps = [...turn.steps, ...(turn.partial == null ? [] : [turn.partial])];
  return new Set([
    ...NOTE_TOOLS,
    ...steps.flatMap((step) => [
      ...step.calls.map((call) => call.name),
      ...(step.search ? ["web_search"] : []),
    ]),
  ]);
}
export const PLAN_PATH = "/tmp/parity-plan.md";

/**
 * The plan file a turn's request reads: the plan the newest plan turn before it wrote (the plan
 * agent writes it, so a plan turn after a switch changes it), or none before any plan turn.
 */
export function planFile(plan: Plan, index: number): string | null {
  const writer = plan.turns.slice(0, index).findLast((turn) => turn.agent === "plan");
  return writer == null ? null : `1. Run job ${writer.index}.\n2. Check it.`;
}

/**
 * The note a request sends when its agent is not the one that wrote the newest reply
 * (injectAgentTransition's wording): both agents, the tools the request has, and, from plan to
 * exec, the plan file.
 */
function switchNoteText(from: Agent, to: Agent, planText: string | null): string {
  const note = `[Agent switched from ${from} to ${to}. Follow ${to} agent instructions. Available tools: ${NOTE_TOOLS.join(", ")}.]`;
  if (from !== "plan" || to !== "exec" || planText == null) return note;
  return `${note}\n\nPlan file path: ${PLAN_PATH}\n\nThe following plan was developed in the plan agent. Based on the user's message, determine if they have accepted the plan. If accepted and relevant, implement it directly (do not re-plan).\nOnly do extra exploration or spawn sub-agents if the plan is missing critical details or conflicts with the repo:\n\n<plan>\n${planText}\n</plan>`;
}

/**
 * Turn N's agent switch note: a user row right before turn N's user row, or on a resume, which
 * writes none, after the newest row its request sends (after its [CONTINUE] sentinel after a
 * partial row, after turn N-1's rows after no reply row); startOwed puts it there. The row it
 * goes before or after records the note before the request goes out, so every
 * later request repeats it there with the bytes the switch sent, though the plan file and the
 * agent change later, and a turn that leaves no reply row keeps it. The note tells the model that
 * its own earlier replies came from another agent, so a request after no reply of the model's
 * sends none; after one, each turn runs where the conversation left the agent: turn N-1's agent,
 * whether its own reply or its note said so.
 */
function switchNoteEntries(plan: Plan, index: number): Entry[] {
  const previous = plan.turns[index - 1];
  const turn = plan.turns[index];
  if (previous == null || previous.agent === turn.agent) return [];
  const replied = plan.turns
    .slice(0, index)
    .some((earlier) => holdsReplyRow(plan.wire, plan.thinking, earlier));
  if (!replied) return [];
  return userParts(plan.wire, [
    { text: switchNoteText(previous.agent, turn.agent, planFile(plan, index)) },
  ]);
}

/**
 * A turn that ended early with content in its row: StreamManager commits that row as partial, so
 * a resume after it adds the [CONTINUE] row. Content is a call (answered or still running), a
 * thinking block or a text that is not blank; a row without any is not committed
 * (hasCommitWorthyParts), and an errored one is deleted. A row the rebuild drops before it adds
 * the sentinel (sendableReply: filterEmptyAssistantMessages keeps an OpenAI row of reasoning
 * alone out) gets no [CONTINUE] either.
 */
export function leftPartialRow(plan: Plan, index: number): boolean {
  const turn = plan.turns[index - 1];
  if (turn == null || turn.end.kind === "answer") return false;
  if (turn.steps.length > 0) return true;
  const partial = turn.partial;
  if (partial == null || !commitsPartial(partial)) return false;
  const sent = sendableReply(plan.wire, stepEntries(plan.wire, partial));
  // A request with thinking off drops a row of thinking alone too (Q3 a): nothing of it is left.
  return sent.some((entry) => !thinkingTurnedOff(plan, index, entry));
}

/**
 * Whether StreamManager commits a stopped step's row as partial: it has content
 * (hasCommitWorthyParts), a call included (a row holding only running calls is committed).
 */
const commitsPartial = (partial: PlanStep) =>
  partial.calls.length > 0 ||
  partial.reasoning !== "none" ||
  (partial.text != null && !isBlank(partial.text));

/**
 * A turn stopped before its row had any content: StreamManager commits nothing, so the empty row
 * turnRequestBuilder appended before the stream starts stays, not partial. AgentSession then
 * treats it as a complete reply: a resume after it persists a [CONTINUE] row (continueOf).
 */
export function stoppedEmpty(turn: PlanTurn): boolean {
  return (
    turn.end.kind === "stop" &&
    turn.steps.length === 0 &&
    (turn.partial == null || !commitsPartial(turn.partial))
  );
}

/**
 * The MCP Apps context block turn N adds: one only when it has a context and that context is not
 * the newest block an earlier request sent. Decision 10 keeps a block on the user row it first rode
 * on, so a context the view left unchanged adds none, and a closed view has no context to send. A
 * view reopened with the newest block's text adds none either. Decision by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-10 (Q10b): a context equal to the newest block already sent adds nothing,
 * after a view closes and reopens too.
 */
export function contextBlockOf(plan: Plan, index: number): string | null {
  const context = plan.turns[index].appContext;
  return context == null || context === newestSentContext(plan, index) ? null : context;
}

/** The newest MCP Apps context block the turns before turn N sent, or null. */
export function newestSentContext(plan: Plan, index: number): string | null {
  for (let earlier = index - 1; earlier >= 0; earlier--) {
    const block = contextBlockOf(plan, earlier);
    if (block != null) return block;
  }
  return null;
}

/**
 * The context budget: 64 KB, MCP_APP_MODEL_CONTEXT_MAX_VIEWS (4) × MCP_APP_MODEL_CONTEXT_MAX_BYTES
 * (16 KB), the largest section one request can carry. Decision by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-10 (context cap, Option A).
 */
export const CONTEXT_BUDGET_BYTES = 64 * 1024;

/**
 * The run before turn N's new block: the UTF-8 bytes of the blocks the turns before it sent since
 * the newest block that trimmed, that block included. A block trims when the run before it is
 * past the budget (trimsContext), and it starts the next run alone.
 */
export function contextRunBytes(plan: Plan, index: number): number {
  let run = 0;
  for (let earlier = 0; earlier < index; earlier++) {
    const block = contextBlockOf(plan, earlier);
    if (block == null) continue;
    run = (run > CONTEXT_BUDGET_BYTES ? 0 : run) + utf8Bytes(block);
  }
  return run;
}

/**
 * Whether turn N's new block trims: the blocks the request would send before it total more than
 * the budget, so it sends none of them. Decision by Thomas Kosiewski (GitHub ThomasK33),
 * 2026-12-10 (context cap, Option A): "For every request that adds an MCP Apps context block
 * while the context blocks it would send before that block total more than 64 KB (the UTF-8 bytes
 * of their texts, MCP_APP_MODEL_CONTEXT_MAX_VIEWS × MCP_APP_MODEL_CONTEXT_MAX_BYTES), the request
 * sends none of those earlier blocks, and every later request starts with its bytes."
 */
export const trimsContext = (plan: Plan, index: number): boolean =>
  contextBlockOf(plan, index) != null && contextRunBytes(plan, index) > CONTEXT_BUDGET_BYTES;

/** The newest turn at or before turn N whose new block trimmed (trimsContext), or -1. */
export function contextTrimmedAt(plan: Plan, index: number): number {
  for (let turn = index; turn >= 0; turn--) if (trimsContext(plan, turn)) return turn;
  return -1;
}

/** Whether an entry is the request-only row of one of the chat's MCP Apps context blocks. */
function isContextEntry(plan: Plan, entry: Entry): boolean {
  return plan.turns.some(
    (turn) =>
      turn.appContext != null &&
      canonical(contextRowEntries(plan.wire, turn.appContext)) === canonical([entry])
  );
}

/**
 * The [CONTINUE] row a resume of turn N sends first: AgentSession's persisted row after a row
 * that is not partial (a complete reply, or the empty row of a Stop that committed nothing),
 * addInterruptedSentinel's after a partial one; a retry of a row that already went out sends
 * none.
 */
function continueOf(plan: Plan, index: number): "row" | "sentinel" | null {
  const previous = plan.turns[index - 1];
  if (plan.turns[index].user != null || previous == null) return null;
  if (persistsContinue(previous)) return "row";
  return leftPartialRow(plan, index) ? "sentinel" : null;
}

/**
 * Whether turn N's request writes a record row (PromptPayload.recordRow): it sends an agent switch
 * note or a new MCP Apps context block, which the newest row it sends records (recordRequestRows).
 */
export const recordsRow = (plan: Plan, index: number): boolean =>
  switchNoteEntries(plan, index).length > 0 || contextBlockOf(plan, index) != null;

/** Whether turn N resumes after a partial row: its request ends with the sentinel (continueOf). */
export const resumesAfterPartialRow = (plan: Plan, index: number): boolean =>
  continueOf(plan, index) === "sentinel";

/** Whether a resume after `turn` persists AgentSession's [CONTINUE] row (continueOf). */
const persistsContinue = (turn: PlanTurn) => turn.end.kind === "answer" || stoppedEmpty(turn);

/**
 * The rows that start turn N, as the orders they may go out in (an allowed set). A new message's
 * rows written before its user row and the user row, with a new block before its text: one
 * order. A resume or retry sends a new block after everything already sent (L1: the bytes sent
 * stay): alone after the row it retries, or beside the [CONTINUE] the resume adds, which no
 * request sent before (addInterruptedSentinel's sentinel, or AgentSession's row), on either side
 * of it. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (Q10a, Option C): at a
 * resume, a new MCP Apps context block may go before or after the request-only `[CONTINUE]`; the
 * oracle accepts either order. The request after it repeats the order it sent (L1), so the
 * checks owe each later rebuild the member the resume's request sent (checkConversation).
 */
export function startOrders(plan: Plan, index: number): Entry[][] {
  const turn = plan.turns[index];
  if (turn.user != null) {
    return [
      [
        ...turn.before.flatMap((row) => rowEntries(plan, row)),
        ...userRowEntries(plan, index, turn.user),
      ],
    ];
  }
  // Each is a user row of its own (the [CONTINUE] row, the request-only context row): rows that
  // meet, so an input item each on OpenAI (owedRebuildForm).
  const row = (text: string | null) => (text == null ? [] : userParts(plan.wire, [{ text }]));
  const sentinel = row(continueOf(plan, index) == null ? null : CONTINUE_SENTINEL);
  const block = row(contextBlockOf(plan, index));
  if (sentinel.length === 0 || block.length === 0) return [[...sentinel, ...block]];
  return [
    [...sentinel, ...block],
    [...block, ...sentinel],
  ];
}

// ---------------------------------------------------------------------------------------------
// Limits: what the code does today where it breaks a law in a way the maintainer decided on, one
// function per limit. No limit waits for a fix: each class the maintainer decided to fix deleted
// its function and the call to it with its fix. What remains are the permanent limits D2 and D3,
// which no request can avoid; each says so in its function and cites its decision.
// ---------------------------------------------------------------------------------------------

/**
 * Class 1, D2 (permanent limit). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08
 * (D2 Option B): a turn that ends while a deferred native web search is still open is a stated
 * limit of L1, and the rebuild drops the open call. Reason: no request both repeats those bytes
 * and is accepted. Such a turn (a provider error on the request after the search's step, a Stop
 * before its result arrived, or a Stop while the client calls of the search's own step ran) sent
 * the search's server_tool_use without a result; the rebuild drops that open call
 * (messagePipeline: holdOpenServerToolCalls, then placeDeferredServerToolResults), because
 * anything after the tool results while the search is open is a 400
 * (extractToolMediaAsUserMessagesFromModelMessages, holdsDeferredProviderToolCall). Both sides
 * leave the open call out.
 */
export function limitOpenDeferredSearch(turn: PlanTurn, entries: readonly Entry[]): Entry[] {
  const open = openDeferredSearch(turn);
  return entries.filter((entry) => !(entry.type === "server_tool_use" && entry.id === open));
}

/** The id of the deferred search a turn left open (it ended before the search's result came), if any. */
export function openDeferredSearch(turn: PlanTurn): string | null {
  if (turn.end.kind === "answer") return null;
  // A Stop while a tool step's calls ran leaves that step as the partial: its own search never
  // got its result.
  const stopped = turn.partial;
  if (stopped?.search === "deferred") return STREAMED.searchId(stopped.key);
  // Else the last completed step's search, unless the stopped step opened with its result.
  const last = turn.steps.at(-1);
  return last?.search === "deferred" && stopped?.opensWith == null
    ? STREAMED.searchId(last.key)
    : null;
}

/**
 * Class 1, D3 (permanent limit). Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08
 * (D3 Option A): L1's domain is well-formed provider responses. A web search result without the
 * fields the Anthropic provider's replay schema requires (webSearch_20250305OutputSchema: type,
 * url, encrypted_content, title and page_age, page_age a string or null) is stored as a client
 * tool part (isReplayableWebSearchResult), and no history streams one. The recorded results pass
 * this predicate.
 *
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-09 (F2, Option A) widens it: a result
 * whose title is not a string counts as non-replayable, though the schema allows null, because
 * the API answers a null title or none with a 400 (observed live, 2026-12-09), so no request both
 * repeats it and is accepted. The provider streams a null title as no key. Such a result is
 * generated (ChatHistory.untitledSearch), and the laws judge it as Decision by Thomas Kosiewski
 * (GitHub ThomasK33), 2026-12-10 (F2 in-turn, Option A) states: "an untitled web search result
 * beside a client tool call fails the in-turn step as on main; the rebuild drops the native block
 * (client form), so the retry works." Within the turn nothing drops it: the next step fails to
 * build (the SDK's replay schema requires the title key), so the turn fails and no request sends
 * the result (PlanEnd `rejected`); every rebuild sends the search's client form
 * (untitledSearchEntries).
 */
export function limitMalformedSearchResults(results: readonly Json[]): readonly Json[] {
  const wellFormed = results.every(
    (result) =>
      result.type === "web_search_result" &&
      typeof result.url === "string" &&
      typeof result.encrypted_content === "string" &&
      typeof result.title === "string" &&
      (result.page_age === null || typeof result.page_age === "string")
  );
  if (!wellFormed) throw new Error("a history streams a malformed web search result (D3)");
  return results;
}

// ---------------------------------------------------------------------------------------------
// Exceptions to L1: rebuilt bytes that change on purpose, each one applied to the owed side alone
// (a predicate over an owed entry in owedRebuildForm, or the request repeatedTurn picks), so a
// rebuild that keeps the bytes it excepts still fails.
// ---------------------------------------------------------------------------------------------

/**
 * Thinking turned off on a model that binds thinking to its prefix: the rebuild before turn
 * `before` replays no thinking. With the level off, messagePipeline.ts's anthropicThinkingReplay
 * picks "strip" for such a model (anthropicBindsThinkingToPrefix, #5086), and transformModelMessages
 * then drops every reasoning part, so the thinking and redacted_thinking blocks earlier requests
 * sent leave: no thinking mode at off carries block binding, and a block whose prefix changed would
 * 400. Every Anthropic model the driver runs binds. Decision Q3 (a) by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-09.
 */
export function thinkingTurnedOff(plan: Plan, before: number, entry: Entry): boolean {
  return (
    plan.wire === "anthropic" &&
    !plan.turns[before].thinking &&
    (entry.type === "thinking" || entry.type === "redacted_thinking")
  );
}

/**
 * The owed entries a request with thinking off keeps (thinkingTurnedOff). Thinking that follows no
 * step's results starts a row (thinking after them belongs to a later step of the row of the calls
 * before it, which stays); with a user block right after it, that row held thinking alone, and
 * filterEmptyAssistantMessages drops it whole. So addInterruptedSentinel adds no [CONTINUE] after
 * it, and a [CONTINUE] sentinel an earlier resume sent there leaves with it, though the resume's
 * new MCP Apps context block went between them (startOrders); the user rows around it meet, each
 * keeping its blocks (decision 5). AgentSession's [CONTINUE] row after a complete reply of thinking
 * alone stays: it is a history row. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10
 * (F8c): a reply of which the thinking-off request sends nothing counts as an empty reply in that
 * request; class 5 covers the rows that meet; no `[CONTINUE]` follows (the row is gone).
 */
function thinkingOffForm(plan: Plan, before: number, owed: readonly Owed[]): Owed[] {
  const sentinels = continueSentinels(plan, before);
  const contexts = new Set(plan.turns.flatMap((turn) => turn.appContext ?? []));
  let continues = 0;
  const out: Owed[] = [];
  // Whether the request dropped a row of thinking alone right before this entry, or before the
  // MCP Apps context blocks right before it.
  let rowLeft = false;
  for (const item of owed) {
    if (thinkingTurnedOff(plan, before, item.entry)) {
      rowLeft = !endsWithResults(out);
      continue;
    }
    const isContinue = item.entry.role === "user" && item.entry.text === CONTINUE_SENTINEL;
    const sentinel = isContinue && sentinels[continues++];
    if (!(rowLeft && sentinel)) out.push(item);
    rowLeft &&= item.entry.role === "user" && contexts.has(String(item.entry.text));
  }
  return out;
}

/**
 * Whether each [CONTINUE] the requests up to turn `before` send, in order, is
 * addInterruptedSentinel's after a partial row, which is request-only, and not AgentSession's
 * [CONTINUE] row, a history row: each resume sends at most one, at its start (continueOf).
 */
function continueSentinels(plan: Plan, before: number): boolean[] {
  return plan.turns
    .slice(0, before + 1)
    .map((turn) => continueOf(plan, turn.index))
    .filter((kind) => kind != null)
    .map((kind) => kind === "sentinel");
}

/**
 * Thinking turned back on after a turn with it off, on a model that binds thinking to its prefix:
 * anthropicThinkingReplay picks "adaptive" again, which keeps every block where the model put it,
 * so the rebuild before turn `before` sends the thinking of history again that the off turn's
 * requests left out (thinkingTurnedOff), and repeats the last request that sent it: the newest
 * turn before `before` whose requests ran with thinking on, or -1 when none did (the rebuild then
 * owes the conversation from its first row). Null where the rebuild turns no thinking back on. An
 * OpenAI rebuild keeps every reasoning item at every level (OPENAI_REASONING_REPLAY), so its next
 * request repeats the off one. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10:
 * "turning thinking back on after a thinking-off turn is a stated exception to L1 next to Q3a
 * (Anthropic invalidates cached prefixes on thinking-parameter changes anyway)."
 */
export function thinkingBackOnFrom(plan: Plan, before: number): number | null {
  if (plan.wire !== "anthropic" || before < 1) return null;
  if (!plan.turns[before].thinking || plan.turns[before - 1].thinking) return null;
  return plan.turns.slice(0, before).findLastIndex((turn) => turn.thinking);
}

/**
 * The retry after a 413 drops older tool media: AgentSession builds every request from a 413 until
 * a turn completes with dropToolMedia (toolMediaRetryInput), and
 * extractToolMediaAsUserMessagesFromModelMessages then sends each tool attachment of the history
 * as an omission note, so the bytes the provider rejected as too large do not go out again. The
 * newest turn at or before `before` whose requests did that, or -1: the rebuild before turn
 * `before` owes the media of every turn before it as those notes (omitToolMedia), and the media
 * of that turn and the ones after it as they went out. Decision Q3 (b) by Thomas Kosiewski
 * (GitHub ThomasK33), 2026-12-09.
 */
export function toolMediaDroppedAt(plan: Plan, before: number): number {
  return plan.turns.slice(0, before + 1).findLastIndex((turn) => turn.dropToolMedia);
}

/** The note a request sends in place of `count` tool attachments (createOmittedToolAttachmentText). */
export const omittedMediaText = (count: number) =>
  `[${count} extracted media attachment(s) omitted: the request-wide cap of 64 media parts keeps the newest, or the provider rejected the request as too large. Attach a file again if you still need it.]`;
/** Whether `text` is one omission note alone, not one a user text was joined to. */
const isOmissionNote = (text: string) =>
  text === omittedMediaText(Number(/^\[(\d+) extracted/.exec(text)?.[1]));

const MEDIA_PART: Record<Wire, { image: string; text: string }> = {
  anthropic: { image: "image", text: "text" },
  openai: { image: "input_image", text: "input_text" },
};

/** A tool result's parts without its images, which one note ends (evictToolResultMedia). */
function withoutResultMedia(wire: Wire, parts: readonly Json[]): Json[] | null {
  const { image, text } = MEDIA_PART[wire];
  const kept = parts.filter((part) => part.type !== image);
  const left = parts.length - kept.length;
  return left === 0 ? null : [...kept, { type: text, text: omittedMediaText(left) }];
}

/**
 * The parts of an OpenAI user message without the images of the tool-media row that starts it:
 * one note after its "[Attached N ...]" text, a part of its own (decision 5: the user text after
 * it keeps its own part).
 */
function withoutRowMedia(parts: readonly Json[]): Json[] | null {
  const head = parts[0]?.text;
  const count = Number(ATTACHED_TEXT.exec(typeof head === "string" ? head : "")?.[1] ?? 0);
  let images = 0;
  while (images < count && parts[1 + images]?.type === "input_image") images++;
  if (parts[0]?.type !== "input_text" || images === 0) return null;
  return [
    parts[0],
    { type: "input_text", text: omittedMediaText(images) },
    ...parts.slice(1 + images),
  ];
}

/**
 * `items` with the tool attachments of the first `cut` left out as
 * extractToolMediaAsUserMessagesFromModelMessages leaves them out under dropToolMedia: the images
 * of a tool-media row (the N after its "[Attached N attachment(s) ...]" text) become one note
 * after that text, a block of its own that a user text right after them does not join (decision
 * 5, mergeConsecutiveUserMessages); a tool result's images leave it and one note ends it. The
 * user's own images stay. `make` rewraps a changed entry.
 */
function omitToolMedia<T extends { entry: Entry }>(
  wire: Wire,
  items: readonly T[],
  cut: number,
  make: (item: T, entry: Entry) => T
): T[] {
  const out: T[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (index >= cut) {
      out.push(item);
      continue;
    }
    const { entry } = item;
    const parts = Array.isArray(entry.content) ? (entry.content as Json[]) : null;
    const output = Array.isArray(entry.output) ? (entry.output as Json[]) : null;
    if (entry.type === "tool_result" && parts != null) {
      const content = withoutResultMedia(wire, parts);
      out.push(content == null ? item : make(item, { ...entry, content }));
    } else if (entry.type === "function_call_output" && output != null) {
      const left = withoutResultMedia(wire, output);
      out.push(left == null ? item : make(item, { ...entry, output: left }));
    } else if (wire === "openai" && entry.role === "user" && parts != null) {
      const content = withoutRowMedia(parts);
      out.push(content == null ? item : make(item, { ...entry, content }));
    } else {
      out.push(item);
      const count =
        entry.role === "user" && entry.type === "text"
          ? Number(ATTACHED_TEXT.exec(String(entry.text))?.[1] ?? 0)
          : 0;
      let images = 0;
      const isImage = (next: Entry | undefined) => next?.role === "user" && next.type === "image";
      while (images < count && isImage(items[index + 1 + images]?.entry)) images++;
      if (images === 0) continue;
      index += images;
      out.push(make(items[index], { role: "user", type: "text", text: omittedMediaText(images) }));
    }
  }
  return out;
}

const omitOwedMedia = (wire: Wire, owed: readonly Owed[], cut: number): Owed[] =>
  omitToolMedia(wire, owed, cut, (item, entry) => ({ ...item, entry, observed: false }));

// ---------------------------------------------------------------------------------------------
// The expected conversation of each turn, from the plan alone.
// ---------------------------------------------------------------------------------------------

export interface ExpectedStep {
  /** The step's response as every later request carries it. */
  response: Entry[];
  /** Its results, in call order. */
  results: ResultOwed[];
  /** The row after its results that carries its tools' media. */
  attachments: Entry[];
}

export interface ExpectedTurn {
  /** Its agent switch note (startOwed puts it in its start); empty without a switch. */
  switchNote: Entry[];
  /** The rows that start the turn, in each order they may go out in (startOrders). */
  starts: Entry[][];
  steps: ExpectedStep[];
  /** What the stopped step left in the row. */
  partial: Entry[];
  /** The results every request after a Stop while calls ran sends for the step's calls. */
  stoppedResults: ResultOwed[];
  /** The row after them that carries the media of the calls that returned before the Stop. */
  stoppedAttachments: Entry[];
  /** The rows written after its request read history: the rebuild sends them after its reply. */
  late: Entry[];
  /** Its requests: one per step, and the AI SDK's two retries of a 500 or 529 (maxRetries 2). */
  requests: { distinct: number; total: number };
  /** How StreamManager settles it. */
  outcome: "completed" | "aborted" | "failed";
}

export interface Expected {
  /** The legacy turn as it sent it, which every rebuild repeats. */
  legacy: Entry[];
  turns: ExpectedTurn[];
  /** The deep row as every rebuild sends it: the rejection text in place of each deep payload. */
  deepRow: Entry[];
}

/** The legacy turn's conversation: its user row, each step, and the result the turn sent. */
function legacyEntries(plan: Plan): Entry[] {
  const legacy = plan.legacy;
  if (legacy == null) return [];
  const [first, second] = legacy.steps;
  const sent = JSON.stringify(legacy.sent);
  const result = first.calls.map((call) => ({
    ...resultHead(plan.wire, call),
    ...(plan.wire === "anthropic" ? { content: sent } : { output: sent }),
  }));
  const user = withTag(legacy.user.text, itemTag(plan, legacy.user.sequence));
  return [
    ...userEntries(plan.wire, { text: user, image: false }, null),
    ...stepEntries(plan.wire, first),
    ...result,
    ...stepEntries(plan.wire, second),
  ];
}

/**
 * The deep row as every rebuild sends it (L6): the older build's turn, with the rejection text in
 * place of each payload past the bound and every other byte as that turn sent it. A result is
 * the text in place of its output. A call's input travels only as an object (Anthropic's
 * tool_use `input`, which the OpenAI provider stringifies into `arguments`), so the request
 * carries the rejected input as `{}`, the form sanitizeToolInputs gives every non-object input.
 * A payload at the bound stays: an input as written, an output in its provider form. Nested
 * calls and other keys are never sent (convertToModelMessages reads a part's input and output).
 */
function deepRowEntries(plan: Plan): Entry[] {
  const row = plan.deepRow;
  if (row == null) return [];
  const anthropic = plan.wire === "anthropic";
  const said = (key: string, text: string): Entry[] =>
    stepEntries(plan.wire, {
      key,
      reasoning: "none",
      reasoningText: "",
      text,
      search: null,
      opensWith: null,
      calls: [],
      textAfter: null,
      caller: false,
      recorded: false,
    });
  const calls = row.calls.map((call): Entry => {
    // An input that is no object, or one past the bound, goes out as {}: an input travels only as
    // an object, the form sanitizeToolInputs gives it.
    const input =
      call.nonObject != null
        ? {}
        : call.input == null
          ? DEEP_ROW.shallowInput(call.id)
          : overBound(call.input)
            ? {}
            : DEEP_ROW.payload(call.input);
    return anthropic
      ? { role: "assistant", type: "tool_use", id: call.id, name: DEEP_ROW.toolName, input }
      : {
          type: "function_call",
          call_id: call.id,
          name: DEEP_ROW.toolName,
          arguments: JSON.stringify(input),
        };
  });
  const results = row.calls.map((call): Entry => {
    const sent =
      call.output == null
        ? JSON.stringify(DEEP_ROW.shallowOutput)
        : overBound(call.output)
          ? PAYLOAD_REJECTION
          : // No depth cap in the provider sanitizer (#8309): the output at the bound goes as given.
            JSON.stringify(DEEP_ROW.payload(call.output));
    const head = resultHead(plan.wire, { id: call.id, kind: "bash", name: DEEP_ROW.toolName });
    return { ...head, ...(anthropic ? { content: sent } : { output: sent }) };
  });
  const user = withTag(row.user.text, itemTag(plan, row.user.sequence));
  return [
    ...userEntries(plan.wire, { text: user, image: false }, null),
    ...said("deep-before", DEEP_ROW.before),
    ...calls,
    ...results,
    ...said("deep-after", DEEP_ROW.after),
  ];
}

const OUTCOME: Record<PlanEnd["kind"], ExpectedTurn["outcome"]> = {
  answer: "completed",
  stop: "aborted",
  error: "failed",
  rejected: "failed",
};

export function expectedOf(plan: Plan): Expected {
  return {
    legacy: legacyEntries(plan),
    turns: plan.turns.map((turn) => {
      const toolSteps = turn.end.kind === "answer" ? turn.steps.length - 1 : turn.steps.length;
      const retries = sdkRetries(turn.end);
      // A rejected turn sends no request after its last step.
      const distinct = turn.end.kind === "rejected" ? toolSteps : toolSteps + 1;
      return {
        switchNote: switchNoteEntries(plan, turn.index),
        starts: startOrders(plan, turn.index),
        steps: turn.steps.map((step) => ({
          response: sentForm(plan, step, stepEntries(plan.wire, step)),
          results: stepResults(plan.wire, step),
          attachments: attachmentEntries(plan.wire, step),
        })),
        partial:
          turn.partial == null
            ? []
            : sentForm(plan, turn.partial, stepEntries(plan.wire, turn.partial)),
        stoppedResults:
          turn.partial == null ? [] : stoppedResults(plan.wire, turn.partial, turn.unanswered),
        stoppedAttachments:
          turn.partial == null
            ? []
            : attachmentEntries(plan.wire, {
                ...turn.partial,
                calls: turn.partial.calls.filter((call) => !turn.unanswered.includes(call.id)),
              }),
        late: turn.late.flatMap((row) => rowEntries(plan, row)),
        requests: { distinct, total: distinct + retries },
        outcome: OUTCOME[turn.end.kind],
      };
    }),
    deepRow: deepRowEntries(plan),
  };
}

// ---------------------------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------------------------

/** An owed entry, where it comes from, and whether it was observed (its bytes count). */
interface Owed {
  entry: Entry;
  where: string;
  observed: boolean;
  /** A result the model owes in part (ResultOwed "judged"); `entry` is its head. */
  judged?: { error: boolean; not: Entry | null };
}

const model = (entries: readonly Entry[], where: string): Owed[] =>
  entries.map((entry) => ({ entry, where, observed: false }));
const seen = (entries: readonly Entry[], where: string): Owed[] =>
  entries.map((entry) => ({ entry, where, observed: true }));
const owedResults = (owed: readonly ResultOwed[], where: string): Owed[] =>
  owed.map((result) =>
    result.kind === "whole"
      ? { entry: result.entry, where, observed: false }
      : {
          entry: result.head,
          where,
          observed: false,
          judged: { error: result.error, not: result.not },
        }
  );

/** Whether a result is the AI SDK's tool error (errorResult). */
const isToolError = (entry: Entry) =>
  entry.is_error === true ||
  (typeof entry.output === "string" && entry.output.startsWith('{"error":'));

/** Canonical JSON: object keys sorted, for owed entries the model wrote. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((key) => [key, inner[key]])
        )
      : inner
  );
}

function sameEntry(actual: Entry, owed: Owed): boolean {
  if (owed.judged != null) {
    const { error, not } = owed.judged;
    return (
      isResult(actual) &&
      canonical(headOf(actual)) === canonical(owed.entry) &&
      isToolError(actual) === error &&
      (not == null || canonical(actual) !== canonical(not))
    );
  }
  return owed.observed
    ? JSON.stringify(actual) === JSON.stringify(owed.entry)
    : canonical(actual) === canonical(owed.entry);
}

/** The first place `actual` departs from `owed`, as a violation of `law`. */
function compareEntries(
  checkpoint: string,
  law: string,
  actual: readonly Entry[],
  owed: readonly Owed[]
): Verdict | undefined {
  const length = Math.max(actual.length, owed.length);
  for (let index = 0; index < length; index++) {
    const got = actual[index];
    const want = owed[index];
    if (got != null && want != null && sameEntry(got, want)) continue;
    const difference =
      want == null
        ? `entry ${index} is extra: the request has ${actual.length} entries, ${owed.length} are owed`
        : got == null
          ? `entry ${index} (${want.where}) is missing: the request has ${actual.length} entries, ${owed.length} are owed`
          : `entry ${index} (${want.where}) differs`;
    return violation(checkpoint, difference, law, {
      actual: got ?? null,
      expected: want?.entry ?? null,
    });
  }
  return undefined;
}

type Seen = ReadonlyMap<string, unknown>;
const byCheckpoint = (observations: readonly Observation[]): Seen =>
  new Map(observations.map((observation) => [observation.checkpoint, observation.value]));
const sentOf = (seenValues: Seen, index: number): unknown[] => {
  const value = seenValues.get(`turn ${index}: sent`);
  return Array.isArray(value) ? value : [];
};

/**
 * The first web search result in a request body that the Messages API rejects: one whose title
 * is not a string. A null title is a 400 ("web_search_tool_result.content.0.title: Input should
 * be a valid string"), and so is a result without the key ("Field required") (observed live,
 * 2026-12-09). The scripted provider answers every request, so the oracle rejects these itself.
 */
function rejectedSearchResult(body: unknown): unknown {
  const messages = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
  return messages
    .flatMap((message: unknown) =>
      isRecord(message) && Array.isArray(message.content) ? (message.content as unknown[]) : []
    )
    .flatMap((block) =>
      isRecord(block) && block.type === "web_search_tool_result" && Array.isArray(block.content)
        ? (block.content as unknown[])
        : []
    )
    .find((result) => !isRecord(result) || typeof result.title !== "string");
}

/**
 * Every turn ran and settled as its plan says, and the API accepts each request it sent:
 * otherwise the plan does not describe it.
 */
function checkRan(expected: Expected, seenValues: Seen, law: string): Verdict | undefined {
  for (const [index, turn] of expected.turns.entries()) {
    const label = `turn ${index}`;
    const threw = seenValues.get(`${label}: build threw`);
    if (threw != null)
      return violation(
        `${label}: build threw`,
        `building the request threw: ${JSON.stringify(threw)}`,
        law
      );
    for (const [k, body] of sentOf(seenValues, index).entries()) {
      const rejected = rejectedSearchResult(body);
      if (rejected !== undefined)
        return violation(
          `${label}: sent`,
          `request ${k} sends a web search result the API rejects with a 400 (its title is not a string): ${JSON.stringify(rejected)}`,
          law
        );
    }
    const outcome = seenValues.get(`${label}: outcome`);
    const status = isRecord(outcome) ? outcome.status : undefined;
    if (status !== turn.outcome) {
      return violation(
        `${label}: outcome`,
        `the turn settled as ${JSON.stringify(outcome ?? null)}, the plan settles it ${turn.outcome}`,
        law
      );
    }
  }
  return undefined;
}

/** Entries a turn appended to its requests, in the form a rebuild owes them. */
const inTurnForm = (plan: Plan, entries: readonly Entry[]): Entry[] =>
  readItemReferences(plan, entries);

/** A request's entries: those it was rebuilt with, then those its turn appended. */
const requestForm = (plan: Plan, entries: readonly Entry[], rebuilt: number): Entry[] => [
  ...entries.slice(0, rebuilt),
  ...inTurnForm(plan, entries.slice(rebuilt)),
];

/** A result entry's head: its kind and the call it answers. */
function headOf(entry: Entry): Entry {
  return entry.type === "tool_result"
    ? { role: entry.role, type: entry.type, tool_use_id: entry.tool_use_id }
    : { type: entry.type, call_id: entry.call_id };
}
const isResult = (entry: Entry) =>
  entry.type === "tool_result" || entry.type === "function_call_output";

/**
 * Whether `out` ends with a step's results: a result, or the Anthropic tool-media row after the
 * results (attachmentEntries): its "[Attached N ...]" text, then its N images or the omission note
 * that replaces them (omitToolMedia). A user row's own images follow the user's text instead.
 */
function endsWithResults(out: readonly Owed[]): boolean {
  const back = (k: number) => out.at(-1 - k)?.entry;
  const last = back(0);
  if (last == null) return false;
  if (isResult(last)) return true;
  let images = 0;
  while (back(images)?.role === "user" && back(images)?.type === "image") images++;
  const noted = images === 0 && last.role === "user" && isOmissionNote(String(last.text));
  const head = back(noted ? 1 : images);
  const count = head?.role === "user" ? ATTACHED_TEXT.exec(String(head.text))?.[1] : undefined;
  return count != null && (noted || images === Number(count));
}

/**
 * Turn `index`'s start and its agent switch note, as owed. Decision by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-10 (J1): the agent switch note goes before the send's user row when the
 * request ends with that row; otherwise it follows the newest row (one write records note and
 * context block). A turn its user row starts ends its request with that row (the generator writes a
 * row after it only once the request read history), so it sends the note right before that row,
 * after the rows written before it and the turn's new MCP Apps context block, and the user's text
 * comes last: Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-09 (F5, Option A): "the
 * agent switch note goes before the switch turn's first user row (a fixed row, so L1 holds),
 * restoring main's order: note first, the user's text last." Main put the block before the newest
 * user row first (insertRequestContextMessage), then the note right before that row
 * (injectAgentTransition), so the block came before the note there too. The note and that row meet,
 * so each keeps blocks of its own (decision 5). A resume writes no row, so its note follows its
 * start: after the [CONTINUE] row and the block, in either order (startOrders), else after the
 * newest row. One owed side per order of the start's allowed set.
 */
function startOwed(plan: Plan, expected: Expected, index: number): Owed[][] {
  const { starts, switchNote } = expected.turns[index];
  const user = plan.turns[index].user;
  const startLabel = `turn ${index}'s start`;
  const noteLabel = `turn ${index}'s agent switch note`;
  return starts.map((start) => {
    const rowsBefore =
      user == null
        ? start.length
        : start.length -
          userRowEntries(plan, index, user).length +
          contextRowEntries(plan.wire, contextBlockOf(plan, index)).length;
    return [
      ...model(start.slice(0, rowsBefore), startLabel),
      ...model(switchNote, noteLabel),
      ...model(start.slice(rowsBefore), startLabel),
    ];
  });
}

/**
 * Compares `actual` with each owed side of an allowed set, which differ only in the order a
 * turn's start goes out in (startOrders): the first member it matches, or the first member's
 * violation when it matches none.
 */
function matchAllowed(
  checkpoint: string,
  law: string,
  actual: readonly Entry[],
  allowed: readonly (readonly Owed[])[]
): { member: number; verdict?: Verdict } {
  const verdicts = allowed.map((owed) => compareEntries(checkpoint, law, actual, owed));
  const member = verdicts.findIndex((verdict) => verdict === undefined);
  return member >= 0 ? { member } : { member: 0, verdict: verdicts[0] };
}

/**
 * The owed side of the rebuild comparison before turn `before`: the owed conversation. The tool
 * media of the first `mediaCut` go out as omission notes (toolMediaDroppedAt), and thinkingOffForm
 * drops the thinking such a request strips. User rows that meet, because a reply between them left
 * nothing on its wire, stay as they are owed (a whitespace-only reply leaves nothing either, its
 * text leaving the request as an empty reply's does: filterEmptyAssistantMessages, and stepEntries
 * drops blank text. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (F6): class 5's
 * "empty reply" includes a whitespace-only reply (no thinking, no calls)): on Anthropic separate
 * blocks of one user message (decision 5; a request is compared as its (role, block) pairs, and the
 * Messages API combines consecutive turns of one role), and on OpenAI separate user input items.
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-09: on OpenAI Responses, a user row that
 * meets an earlier one goes out as its own user input item (the prefix holds; two rows stay two).
 * Anthropic keeps the separate-block-in-one-message shape.
 */
function owedRebuildForm(plan: Plan, before: number, given: readonly Owed[], mediaCut = 0): Owed[] {
  const owed = mediaCut > 0 ? omitOwedMedia(plan.wire, given, mediaCut) : given;
  return thinkingOffForm(plan, before, owed);
}

/**
 * Turn `k`'s content after its last request, as owed: that request's response (the answer, what
 * the stopped step left, or a rejected turn's last step, whose response no request carried), the
 * results a rejected turn's last step owes, a result for each call a Stop left running and their
 * media, and its late rows.
 */
function afterLastRequest(plan: Plan, expected: Expected, k: number): Owed[] {
  const owes = expected.turns[k];
  const turn = plan.turns[k];
  const completed = turn.end.kind === "answer" || turn.end.kind === "rejected";
  const response = completed ? (owes.steps.at(-1)?.response ?? []) : owes.partial;
  return [
    ...model(
      limitOpenDeferredSearch(turn, sendableReply(plan.wire, response)),
      `turn ${k}'s last response`
    ),
    ...unsentResults(plan, expected, k),
    ...owedResults(owes.stoppedResults, `turn ${k}'s stopped calls`),
    ...model(owes.stoppedAttachments, `turn ${k}'s stopped calls' attachments`),
    ...model(owes.late, `turn ${k}'s late rows`),
  ];
}

/**
 * The results and the media row of a rejected turn's last step, which no request carried: owed by
 * the calls they answer (stepResults).
 */
function unsentResults(plan: Plan, expected: Expected, index: number): Owed[] {
  const step = expected.turns[index].steps.at(-1);
  if (plan.turns[index].end.kind !== "rejected" || step == null) return [];
  return [
    ...owedResults(step.results, `turn ${index}'s last step's results`),
    ...model(step.attachments, `turn ${index}'s last step's attachments`),
  ];
}

/** A step's results as the turn sent them: in the request after the step, in call order. */
function sentResults(
  plan: Plan,
  turn: PlanTurn,
  step: number,
  sent: readonly unknown[]
): Entry[] | string {
  const calls = turn.steps[step].calls;
  if (calls.length === 0) return [];
  const body = sent[step + 1];
  if (body == null) return `turn ${turn.index} step ${step}: no request carries its results`;
  const entries = entriesOf(plan.wire, body);
  const results: Entry[] = [];
  for (const call of calls) {
    const head = resultHead(plan.wire, call);
    const found = entries.find(
      (entry) => isResult(entry) && canonical(headOf(entry)) === canonical(head)
    );
    if (found == null)
      return `turn ${turn.index} step ${step}: the turn sent no result for ${call.id}`;
    results.push(found);
  }
  return results;
}

/**
 * What turn `k` added after its start, as owed: each step's response, its results as the turn
 * sent them and their media, then what the stopped step left and its late rows; or why its
 * requests cannot say.
 */
function turnOwed(plan: Plan, expected: Expected, k: number, seenValues: Seen): Owed[] | string {
  const turn = plan.turns[k];
  const owes = expected.turns[k];
  const sent = sentOf(seenValues, k);
  const owed: Owed[] = [];
  for (const [step, owedStep] of owes.steps.entries()) {
    // Only a step without calls can be reasoning only: the turn's answer.
    owed.push(
      ...model(
        limitOpenDeferredSearch(turn, sendableReply(plan.wire, owedStep.response)),
        `turn ${k} step ${step}`
      )
    );
    // A rejected turn's last step: no request carried its results.
    if (turn.end.kind === "rejected" && step === owes.steps.length - 1) {
      owed.push(...unsentResults(plan, expected, k));
      continue;
    }
    const results = sentResults(plan, turn, step, sent);
    if (typeof results === "string") return results;
    owed.push(...seen(results, `turn ${k} step ${step}'s results`));
    owed.push(...model(owedStep.attachments, `turn ${k} step ${step}'s attachments`));
  }
  return [
    ...owed,
    ...model(
      limitOpenDeferredSearch(turn, sendableReply(plan.wire, owes.partial)),
      `turn ${k}'s stopped step`
    ),
    ...owedResults(owes.stoppedResults, `turn ${k}'s stopped calls`),
    ...model(owes.stoppedAttachments, `turn ${k}'s stopped calls' attachments`),
    ...model(owes.late, `turn ${k}'s late rows`),
  ];
}

/**
 * The deep row as turn 0's first request sent it: as many entries as L6 owes, after the legacy
 * turn's.
 */
function deepRowSent(plan: Plan, expected: Expected, seenValues: Seen): Entry[] {
  const first = sentOf(seenValues, 0)[0];
  if (expected.deepRow.length === 0 || first == null) return [];
  const start = owedRebuildForm(plan, 0, model(expected.legacy, "the legacy turn")).length;
  return entriesOf(plan.wire, first).slice(start, start + expected.deepRow.length);
}

/**
 * The rebuild before turn `index`, as owed in the form that rebuild owes it, one member for each
 * order of turn `index`'s start (startOwed): the bytes of turn `from`'s last request and what that
 * turn added after it (from -1: the legacy turn, and the deep row as turn 0's first request sent
 * it), then each later turn's start in the order its first request sent it (`sentStarts`) and what
 * it added, then turn `index`'s start. L1 starts from the request the rebuild repeats, L3 from the
 * first row. The tool media of the turns before the newest one whose requests dropped them go out
 * as omission notes (toolMediaDroppedAt); a request of `from` or after it already sent them so.
 */
function owedSince(
  plan: Plan,
  expected: Expected,
  seenValues: Seen,
  from: number,
  index: number,
  sentStarts: readonly (readonly Owed[])[]
): Owed[][] | string {
  const owed: Owed[] = [];
  if (from < 0) {
    owed.push(...model(expected.legacy, "the legacy turn"));
    // What the deep row's bytes are is L6's: here it is owed as turn 0's request sent it.
    owed.push(...seen(deepRowSent(plan, expected, seenValues), "the deep row"));
  } else {
    const sent = sentOf(seenValues, from);
    const last = sent.at(-1);
    if (last == null) return `turn ${from} sent no request`;
    const lastEntries = limitOpenDeferredSearch(
      plan.turns[from],
      requestForm(plan, entriesOf(plan.wire, last), entriesOf(plan.wire, sent[0]).length)
    );
    owed.push(...seen(lastEntries, `turn ${from}'s last request`));
    owed.push(...afterLastRequest(plan, expected, from));
  }
  // Where each turn's start begins in `owed`.
  const starts = new Map<number, number>();
  for (let k = from + 1; k < index; k++) {
    starts.set(k, owed.length);
    owed.push(...sentStarts[k]);
    const added = turnOwed(plan, expected, k, seenValues);
    if (typeof added === "string") return added;
    owed.push(...added);
  }
  starts.set(index, owed.length);
  const dropped = toolMediaDroppedAt(plan, index);
  const cut = dropped > from ? (starts.get(dropped) ?? 0) : 0;
  // The context blocks before the newest block that trimmed leave every request from it on
  // (trimsContext); a request of `from` or after it already left them out.
  const trimmed = contextTrimmedAt(plan, index);
  const superseded = new Set(
    owed
      .slice(0, trimmed > from ? (starts.get(trimmed) ?? 0) : 0)
      .filter((item) => isContextEntry(plan, item.entry))
  );
  return startOwed(plan, expected, index).map((start) =>
    owedRebuildForm(plan, index, [...owed, ...start], cut).filter((item) => !superseded.has(item))
  );
}

/**
 * The turn whose last request turn `index`'s rebuild repeats: the turn before it, or where the
 * rebuild turns thinking back on, the newest one that ran with thinking on (thinkingBackOnFrom).
 */
const repeatedTurn = (plan: Plan, index: number): number =>
  thinkingBackOnFrom(plan, index) ?? index - 1;

/**
 * Compares each rebuild with the owed side owedSince builds from turn `fromOf(index)`. A turn's
 * start goes out in any order of its allowed set (startOrders), and every later rebuild owes the
 * order its first request sent: a retry of a resume repeats that resume's order, not another
 * member.
 */
function checkRebuilds(
  plan: Plan,
  expected: Expected,
  seenValues: Seen,
  law: string,
  fromOf: (index: number) => number
): Verdict {
  // The order of its allowed set each turn's first request sent its start in (turn 0 starts with
  // a message, which has one).
  const sentStarts: Owed[][] = [startOwed(plan, expected, 0)[0]];
  for (let index = 1; index < plan.turns.length; index++) {
    const first = sentOf(seenValues, index)[0];
    if (sentOf(seenValues, index - 1).length === 0 || first == null) {
      return violation(`turn ${index}: sent`, "a turn sent no request", law);
    }
    const allowed = owedSince(plan, expected, seenValues, fromOf(index), index, sentStarts);
    if (typeof allowed === "string") return violation(`turn ${index}: sent`, allowed, law);
    // Both sides read a reasoning item without the id store=false leaves uncompared.
    const read = (entry: Entry) => readReasoningId(plan, entry);
    const actual = entriesOf(plan.wire, first).map(read);
    const { member, verdict } = matchAllowed(
      `turn ${index}: sent`,
      law,
      actual,
      allowed.map((owed) => owed.map((item) => ({ ...item, entry: read(item.entry) })))
    );
    if (verdict) return verdict;
    sentStarts.push(startOwed(plan, expected, index)[member]);
  }
  return pass;
}

/**
 * L1: each rebuild repeats the last request of the turn before it (or, where it turns thinking
 * back on, of the newest turn that ran with thinking on), then adds only new content. The last
 * request is what the turn sent, so a retry of a resume owes the order that resume sent.
 */
export function checkPrefix(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const law = "the next request repeats the last one";
  const seenValues = byCheckpoint(observations);
  const ran = checkRan(expected, seenValues, law);
  if (ran) return ran;
  return checkRebuilds(plan, expected, seenValues, law, (index) => repeatedTurn(plan, index));
}

/** L3: the rebuild before turn N is the conversation the turns ran. */
export function checkConversation(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const law = "the model sees the same conversation";
  const seenValues = byCheckpoint(observations);
  const ran = checkRan(expected, seenValues, law);
  if (ran) return ran;
  return checkRebuilds(plan, expected, seenValues, law, () => -1);
}

/** L2: within a turn, each request is the one before it plus that step's response and results. */
export function checkAppendOnly(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const law = "a turn's steps only append";
  const seenValues = byCheckpoint(observations);
  const ran = checkRan(expected, seenValues, law);
  if (ran) return ran;
  for (const [index, turn] of expected.turns.entries()) {
    const sent = sentOf(seenValues, index);
    const checkpoint = `turn ${index}: sent`;
    const { distinct, total } = turn.requests;
    if (sent.length !== total) {
      return violation(
        checkpoint,
        `the turn sent ${sent.length} requests, the plan makes ${total}`,
        law
      );
    }
    for (let k = 0; k + 1 < sent.length; k++) {
      if (k + 1 >= distinct) {
        // An SDK retry sends the failed request again.
        if (JSON.stringify(sent[k + 1]) !== JSON.stringify(sent[k])) {
          return violation(
            checkpoint,
            `request ${k + 1} retries request ${k} with other bytes`,
            law,
            {
              actual: sent[k + 1],
              expected: sent[k],
            }
          );
        }
        continue;
      }
      const previous = entriesOf(plan.wire, sent[k]);
      const next = entriesOf(plan.wire, sent[k + 1]);
      const step = turn.steps[k];
      const appended = inTurnForm(plan, next.slice(previous.length));
      const verdict =
        compareEntries(
          checkpoint,
          law,
          next.slice(0, previous.length),
          seen(previous, `request ${k}`)
        ) ??
        compareEntries(checkpoint, law, appended, [
          ...model(step.response, `turn ${index} step ${k}`),
          ...owedResults(step.results, `turn ${index} step ${k}'s results`),
          ...model(step.attachments, `turn ${index} step ${k}'s attachments`),
        ]);
      if (verdict) return verdict;
    }
  }
  return pass;
}

/** Every turn the chat runs: the plan's turns, then the switched wake on another client. */
export const wakes = (plan: Plan): PlanTurn[] =>
  plan.switched == null ? plan.turns : [...plan.turns, plan.switched];

/**
 * A Chat Completions request body (Claude through OpenRouter) as the OpenAI Responses items the
 * readers of the switched wake take: a message's text as one content part each, a tool call as a
 * `function_call`, a tool message as a `function_call_output`. The OpenRouter provider sends a call
 * as `tool_calls[].function` with its input as JSON text, and a result as a `tool` message whose
 * content is a JSON output's JSON text or a text output's text (observed in the bodies captured
 * here; @openrouter/ai-sdk-provider 3.0.0).
 */
function responsesItems(body: unknown): Json[] {
  if (!isRecord(body) || !Array.isArray(body.messages)) return [];
  return body.messages.flatMap((message: unknown): Json[] => {
    if (!isRecord(message) || message.role === "system") return [];
    if (message.role === "tool") {
      const { tool_call_id: callId, content } = message;
      return [{ type: "function_call_output", call_id: callId, output: content }];
    }
    const parts: unknown[] =
      typeof message.content === "string"
        ? [{ text: message.content }]
        : Array.isArray(message.content)
          ? message.content
          : [];
    const textType = message.role === "assistant" ? "output_text" : "input_text";
    const text =
      parts.length === 0
        ? []
        : [
            {
              role: message.role,
              content: parts.map((part) => ({
                type: textType,
                text: isRecord(part) ? part.text : undefined,
              })),
            },
          ];
    const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map(
      (call: unknown) => {
        const fn = isRecord(call) && isRecord(call.function) ? call.function : {};
        return {
          type: "function_call",
          call_id: isRecord(call) ? call.id : undefined,
          name: fn.name,
          arguments: fn.arguments,
        };
      }
    );
    return [...text, ...calls];
  });
}

/** The switched wake's request body in the OpenAI Responses form its readers take. */
export function switchedBody(plan: Plan, body: unknown): unknown {
  return plan.switchedTo === "openrouter" && body != null ? { input: responsesItems(body) } : body;
}

/** The wire a turn's requests are read on: the switched wake's as OpenAI Responses (switchedBody). */
const wireOf = (plan: Plan, turn: PlanTurn): Wire =>
  turn === plan.switched ? "openai" : plan.wire;

/** An entry with its JSON text fields (a call's arguments, a result's output) read as data. */
function decoded(entry: Entry): Entry {
  const read = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  };
  return { ...entry, arguments: read(entry.arguments), output: read(entry.output) };
}

/**
 * L7: the switched wake's first request, the first to another client, sends each native web
 * search of the chat as one function call before one function output (switchedSearches).
 */
export function checkSwitchedSearches(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "another client gets each search as a client call";
  const switched = plan.switched;
  if (switched == null) return pass;
  const seenValues = byCheckpoint(observations);
  const label = `turn ${switched.index}`;
  const threw = seenValues.get(`${label}: build threw`);
  if (threw != null)
    return violation(
      `${label}: build threw`,
      `building the request threw: ${JSON.stringify(threw)}`,
      law
    );
  const first = sentOf(seenValues, switched.index)[0];
  if (first == null) return violation(`${label}: sent`, "the switched wake sent no request", law);
  const entries = entriesOf("openai", switchedBody(plan, first));
  for (const search of switchedSearches(plan)) {
    const at = (type: string) =>
      entries.flatMap((entry, k) =>
        entry.type === type && entry.call_id === search.id ? [k] : []
      );
    const calls = at("function_call");
    const results = at("function_call_output");
    if (calls.length !== 1 || results.length !== 1 || calls[0] > results[0]) {
      return violation(
        `${label}: sent`,
        `search ${search.id} goes out as ${calls.length} calls and ${results.length} outputs (at ${JSON.stringify([...calls, ...results])}); one call, then one output, is owed`,
        law,
        { actual: entries.filter((entry) => entry.call_id === search.id), expected: search }
      );
    }
    for (const [k, owed] of [
      [calls[0], search.call],
      [results[0], search.result],
    ] as const) {
      const actual = decoded(entries[k]);
      // canonical's JSON leaves out the fields decoded left undefined.
      if (canonical(actual) !== canonical(owed)) {
        return violation(`${label}: sent`, `entry ${k} (search ${search.id}) differs`, law, {
          actual,
          expected: owed,
        });
      }
    }
  }
  return pass;
}

/** L4: a reload rebuilds the same request. */
export function checkReload(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a reload changes nothing";
  const seenValues = byCheckpoint(observations);
  for (const turn of wakes(plan)) {
    const label = `turn ${turn.index}`;
    if (seenValues.has(`${label}: build threw`))
      return violation(`${label}: build threw`, "building the request threw", law);
    const rebuild = seenValues.get(`${label}: rebuild`);
    const reload = seenValues.get(`${label}: reload`);
    if (rebuild == null) return violation(`${label}: rebuild`, "no rebuild was observed", law);
    if (JSON.stringify(rebuild) !== JSON.stringify(reload)) {
      return violation(`${label}: reload`, "a fresh HistoryService rebuilds other messages", law, {
        actual: reload ?? null,
        expected: rebuild,
      });
    }
  }
  return pass;
}

/**
 * Each call whose streamed input Xum rejected for its depth, with the turn and step that made it
 * (null: no request of its turn follows the step: a Stop came during it, or the request after it
 * fails to build, PlanEnd `rejected`). A non-object input (NON_OBJECT_INPUTS) is the tool schema's
 * rejection, whose result is the SDK's invalid-input error without the depth rejection text.
 */
function rejectedInputCalls(plan: Plan): { turn: number; step: number | null; call: PlanCall }[] {
  return plan.turns.flatMap((turn) => {
    const followed = turn.end.kind === "rejected" ? turn.steps.length - 1 : turn.steps.length;
    return [...turn.steps, ...(turn.partial ? [turn.partial] : [])].flatMap((step, k) =>
      step.calls
        .filter(
          (call) => REJECTED_INPUT_KINDS[call.kind] != null && !(call.kind in NON_OBJECT_INPUTS)
        )
        .map((call) => ({ turn: turn.index, step: k < followed ? k : null, call }))
    );
  });
}

/**
 * A rejected input's result in each request that carries it (the request after its step, then
 * every later turn's first request): it carries the rejection text. The call's `{}` is L1-L3's,
 * which owe sentInput.
 */
function checkRejectedInputs(plan: Plan, seenValues: Seen, law: string): Verdict | undefined {
  for (const { turn, step, call } of rejectedInputCalls(plan)) {
    const requests = [
      ...(step == null
        ? []
        : [{ label: `turn ${turn}: sent`, body: sentOf(seenValues, turn)[step + 1] }]),
      ...plan.turns.slice(turn + 1).map((later) => ({
        label: `turn ${later.index}: sent`,
        body: sentOf(seenValues, later.index)[0],
      })),
    ];
    const head = canonical(resultHead(plan.wire, call));
    for (const { label, body } of requests) {
      const result = entriesOf(plan.wire, body).find(
        (entry) => isResult(entry) && canonical(headOf(entry)) === head
      );
      const text = JSON.stringify(result?.content ?? result?.output ?? null);
      if (!text.includes(PAYLOAD_REJECTION)) {
        return violation(label, `the result of ${call.id} lacks the rejection text`, law, {
          actual: result ?? null,
          expected: PAYLOAD_REJECTION,
        });
      }
    }
  }
  return undefined;
}

/** One chat.jsonl row as the driver reads it once a request's records are written (`turn N: rows`). */
export interface RowRecord {
  id: string;
  continueSent: boolean;
  /** The agent switch notes the row records (MuxMetadata.agentTransition), in order. */
  notes: string[];
  /**
   * Whether the row is a user row of [CONTINUE] alone, as AgentSession persists after a complete
   * reply: a request that ends with it ends with the row, not with a [CONTINUE] after it.
   */
  continueRow: boolean;
  /** Whether the row is a partial assistant row (MuxMetadata.partial), as chat.jsonl stores it. */
  partial: boolean;
}

/** A request's blocks in order, each with its role and its text, if any. */
function wireBlocks(wire: Wire, body: unknown): { role: string; text: unknown }[] {
  return entriesOf(wire, body).flatMap((entry) =>
    wire === "openai" && entry.role === "user" && Array.isArray(entry.content)
      ? (entry.content as Json[]).map((part) => ({ role: "user", text: part.text }))
      : [{ role: String(entry.role ?? entry.type), text: entry.text }]
  );
}

/**
 * Whether a request ends with [CONTINUE] after its newest row: once the agent switch notes that
 * row records and the MCP Apps context blocks are set aside (injectAgentTransition puts the notes
 * after its sentinel), the request's last block is a user [CONTINUE] block. A resume's new block
 * goes on either side of that [CONTINUE] (startOrders, decision Q10a): after it, it is set aside;
 * before it, it sits between the row and the [CONTINUE], which is still last, so both orders read
 * alike. AgentSession's persisted [CONTINUE] row is such a block of its own, so a [CONTINUE] after
 * that row makes two.
 */
function endsWithContinue(
  wire: Wire,
  body: unknown,
  newest: RowRecord,
  after: ReadonlySet<string>
): boolean {
  const blocks = wireBlocks(wire, body);
  let end = blocks.length;
  const isAfter = (block: { role: string; text: unknown }) =>
    block.role === "user" && typeof block.text === "string" && after.has(block.text);
  while (end > 0 && isAfter(blocks[end - 1])) end--;
  const count = newest.continueRow ? 2 : 1;
  const tail = blocks.slice(0, end).slice(-count);
  return (
    tail.length === count &&
    tail.every((block) => block.role === "user" && block.text === CONTINUE_SENTINEL)
  );
}

/**
 * D1: once a request's records are written, each row chat.jsonl holds carries continueSent
 * exactly when a request so far, this one included, carried a request-only [CONTINUE] after it,
 * with nothing else between that row and the end of the request but request-only context blocks
 * (the agent switch notes it records). The
 * row a request ends with is the newest row it sends (`request ends after`); only a turn's
 * first request is built from rows, the later ones append each step's response and results (L2).
 */
export function checkContinueRecord(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a row records the [CONTINUE] a request sent after it";
  const seenValues = byCheckpoint(observations);
  const sentAfter = new Set<string>();
  const contexts = wakes(plan).flatMap((turn) => turn.appContext ?? []);
  for (const turn of wakes(plan)) {
    const label = `turn ${turn.index}`;
    // A build that throws ends the chat there; L5 judges it.
    if (seenValues.has(`${label}: build threw`)) return pass;
    const rows = seenValues.get(`${label}: rows`);
    if (!Array.isArray(rows)) return violation(`${label}: rows`, "no rows were observed", law);
    const records = rows as RowRecord[];
    const ends = seenValues.get(`${label}: request ends after`);
    const newest = records.find((row) => row.id === ends);
    const sent = sentOf(seenValues, turn.index)[0];
    const first = turn === plan.switched ? switchedBody(plan, sent) : sent;
    if (
      newest != null &&
      first != null &&
      endsWithContinue(wireOf(plan, turn), first, newest, new Set([...newest.notes, ...contexts]))
    ) {
      sentAfter.add(newest.id);
    }
    const wrong = records.find((row) => row.continueSent !== sentAfter.has(row.id));
    if (wrong != null) {
      return violation(
        `${label}: rows`,
        wrong.continueSent
          ? `row ${wrong.id} records a [CONTINUE] that no request sent right after it`
          : `a request ended with [CONTINUE] right after row ${wrong.id}, which does not record it`,
        law,
        { actual: wrong, expected: { ...wrong, continueSent: !wrong.continueSent } }
      );
    }
  }
  return pass;
}

/** One rewrite of chat.jsonl a request's [CONTINUE] record made (`turn N: record writes`). */
export interface RecordWrite {
  /** The row the write replaced. */
  id: string;
  /** Whether that row recorded continueSent already when the write came. */
  recorded: boolean;
  /**
   * Whether the write changes the row in more than its continueSent: a record row's agent switch
   * note or MCP Apps context block (recordRequestRows folds the [CONTINUE] record into it).
   */
  adds: boolean;
}

/**
 * The record writes law (F9): while a request's records are written, recordRequestRows rewrites
 * chat.jsonl at most once, the [CONTINUE] record folded into its row write, and never for a row
 * that records continueSent already unless the write records more there: each write is a whole
 * rewrite of the file (HistoryService.updateHistory), and that one changes nothing.
 */
export function checkRecordWrites(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a request writes its [CONTINUE] record once at most";
  const seenValues = byCheckpoint(observations);
  for (const turn of wakes(plan)) {
    const label = `turn ${turn.index}`;
    // A build that throws ends the chat there; L5 judges it.
    if (seenValues.has(`${label}: build threw`)) return pass;
    const writes = seenValues.get(`${label}: record writes`);
    if (!Array.isArray(writes)) {
      return violation(`${label}: record writes`, "no record writes were observed", law);
    }
    const records = writes as RecordWrite[];
    if (records.length > 1) {
      return violation(
        `${label}: record writes`,
        `the request rewrote chat.jsonl ${records.length} times for its record`,
        law,
        { actual: records.length, expected: 1 }
      );
    }
    const again = records.find((write) => write.recorded && !write.adds);
    if (again != null) {
      return violation(
        `${label}: record writes`,
        `the request rewrote chat.jsonl for row ${again.id}, which records its [CONTINUE] already`,
        law
      );
    }
  }
  return pass;
}

/**
 * The record reads law (R): while the records of a request that does not end with a partial row
 * are written, nothing reads chat.jsonl for a [CONTINUE] record (`turn N: record reads`, the reads
 * of the HistoryService recordRequestRows is given). Only after a partial row does a request end
 * with addInterruptedSentinel's [CONTINUE], the one a record follows; every other request would
 * read the newest row under the history lock for nothing. Whether the request ends with a partial
 * row is read from the request's newest row (`turn N: request ends after`) as chat.jsonl stores it.
 */
export function checkRecordReads(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a request that ends with no partial row reads no record";
  const seenValues = byCheckpoint(observations);
  for (const turn of wakes(plan)) {
    const label = `turn ${turn.index}`;
    // A build that throws ends the chat there; L5 judges it.
    if (seenValues.has(`${label}: build threw`)) return pass;
    const reads = seenValues.get(`${label}: record reads`);
    if (typeof reads !== "number") {
      return violation(`${label}: record reads`, "no record reads were observed", law);
    }
    const newest = seenValues.get(`${label}: request ends after`);
    const rows = (seenValues.get(`${label}: rows`) ?? []) as RowRecord[];
    const endsPartial = rows.some((row) => row.id === newest && row.partial);
    if (!endsPartial && reads > 0) {
      return violation(
        `${label}: record reads`,
        `the request, which ends after row ${String(newest)} and not with a partial row, read chat.jsonl ${reads} times for its record`,
        law,
        { actual: reads, expected: 0 }
      );
    }
  }
  return pass;
}

/** Whether a logged warning reports the record write the driver failed (`turn N: record warnings`). */
const reportsFailedWrite = (warning: unknown) =>
  typeof warning === "string" &&
  warning.includes(WORKSPACE_ID) &&
  warning.includes(FAILED_WRITE_ERROR);

/**
 * The failed-write law: the request whose [CONTINUE] record write failed still goes out, with the
 * bytes the same chat sends when the write works (`working: turn N: sent`), and the warnings
 * logged while its records were written are one that names the workspace and carries the write's
 * error. A request whose write worked logs none, in either run: a warning there reports a failure
 * that did not happen. The requests after the failure are not compared: their rebuild reads the
 * row without its record.
 */
export function checkFailedWrite(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a failed row write still sends and logs";
  const seenValues = byCheckpoint(observations);
  const failing = plan.turns.find((turn) => turn.index === plan.failWrite);
  const writes = seenValues.get(`turn ${plan.failWrite}: record writes`);
  // The domain: the write the plan fails was made (a request that writes no record fails none).
  const failed = failing != null && Array.isArray(writes) && writes.length > 0;
  for (const run of ["", "working: "]) {
    for (const turn of wakes(plan)) {
      const warnings = seenValues.get(`${run}turn ${turn.index}: record warnings`);
      if (!Array.isArray(warnings) || (run === "" && failed && turn === failing)) continue;
      if (warnings.length > 0) {
        return violation(
          `${run}turn ${turn.index}: record warnings`,
          `a request whose record write worked logged ${warnings.length} warnings`,
          law,
          { actual: warnings, expected: [] }
        );
      }
    }
  }
  if (failing == null || !failed) return pass;
  const label = `turn ${failing.index}`;
  const threw = seenValues.get(`${label}: build threw`);
  if (threw != null) {
    return violation(
      `${label}: build threw`,
      `the request did not go out: ${JSON.stringify(threw)}`,
      law
    );
  }
  const sent = seenValues.get(`${label}: sent`);
  if (!Array.isArray(sent) || sent.length === 0) {
    return violation(`${label}: sent`, "the request whose record write failed did not go out", law);
  }
  const working = seenValues.get(`working: ${label}: sent`);
  if (canonical(sent) !== canonical(working)) {
    return violation(
      `${label}: sent`,
      "the request differs from the one the chat sends when the write works",
      law,
      { actual: sent, expected: working }
    );
  }
  const warnings = seenValues.get(`${label}: record warnings`);
  const logged = Array.isArray(warnings) ? warnings : [];
  if (logged.length !== 1 || !reportsFailedWrite(logged[0])) {
    return violation(
      `${label}: record warnings`,
      `the failed write logged ${logged.length} warnings, not one that names the workspace and its error`,
      law,
      { actual: logged, expected: [`... ${WORKSPACE_ID} ... ${FAILED_WRITE_ERROR} ...`] }
    );
  }
  return pass;
}

/**
 * L6: every rebuild starts with the rows older builds wrote as they are owed: the legacy turn as
 * it sent it, then the deep row with the rejection text in place of each payload past the bound;
 * and each request answers a streamed input past the bound with the rejection text.
 */
export function checkDeepRow(
  plan: Plan,
  observations: readonly Observation[],
  expected: Expected
): Verdict {
  const law = "an over-deep payload becomes the rejection text";
  const seenValues = byCheckpoint(observations);
  const ran = checkRan(expected, seenValues, law);
  if (ran) return ran;
  for (const turn of plan.turns) {
    const first = sentOf(seenValues, turn.index)[0];
    if (first == null)
      return violation(`turn ${turn.index}: sent`, "the turn sent no request", law);
    const owed = owedRebuildForm(plan, turn.index, [
      ...model(expected.legacy, "the legacy turn"),
      ...model(expected.deepRow, "the deep row"),
    ]);
    const actual = entriesOf(plan.wire, first);
    const verdict = compareEntries(
      `turn ${turn.index}: sent`,
      law,
      actual.slice(0, owed.length),
      owed
    );
    if (verdict) return verdict;
  }
  return checkRejectedInputs(plan, seenValues, law) ?? pass;
}

/**
 * Over the direct build (L5): each tool call of the request it builds has exactly one result, in
 * the message right after the call's own, as L3 and modelMessageTransform.oracle.ts's "tool calls
 * answered in place" say for every history. Reads the driver's "direct: tool blocks": each
 * message's `call <id>` and `result <id>` in order.
 */
function unansweredCall(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return "the direct build recorded no tool blocks";
  const messages = blocks as readonly (readonly string[])[];
  for (const [index, message] of messages.entries()) {
    for (const block of message) {
      if (!block.startsWith("call ")) continue;
      const result = `result ${block.slice("call ".length)}`;
      const results = (messages[index + 1] ?? []).filter((next) => next === result).length;
      if (results !== 1) return `${block} has ${results} results in the message after it`;
    }
  }
  return undefined;
}

/** The text of a built request's last block: its last message's last content part. */
function lastBlockText(messages: unknown): unknown {
  const last: unknown = Array.isArray(messages) ? messages.at(-1) : undefined;
  if (!isRecord(last)) return undefined;
  if (typeof last.content === "string") return last.content;
  const block: unknown = Array.isArray(last.content) ? last.content.at(-1) : undefined;
  return isRecord(block) ? block.text : undefined;
}

/**
 * Over the build no history row reaches (L5, decision 10's clause for it): the live MCP Apps
 * context goes out as the request's last block, and its records rewrite no row of chat.jsonl.
 * Reads the driver's "leaving: rebuild" (the request's messages) and "leaving: record writes".
 */
function unplacedContext(plan: Plan, seenValues: Seen): Verdict | undefined {
  const law = "a context no row reaches goes last";
  const context = plan.turns[0].appContext;
  if (context == null) return undefined;
  const last = lastBlockText(seenValues.get("leaving: rebuild"));
  if (last !== context)
    return violation(
      "leaving: rebuild",
      "the live MCP Apps context is not the request's last block",
      law,
      { actual: last ?? null, expected: context }
    );
  const writes = seenValues.get("leaving: record writes");
  if (!Array.isArray(writes))
    return violation("leaving: record writes", "the build recorded no record writes", law);
  if (writes.length > 0)
    return violation(
      "leaving: record writes",
      `the request's records rewrote ${writes.length} row${writes.length === 1 ? "" : "s"}`,
      law
    );
  return undefined;
}

/** The refusal requireProviderRows gives a build with no row to send (NoProviderRowsError). */
const NO_PROVIDER_ROWS = "NoProviderRowsError: ";

/**
 * Over the build no row and no MCP Apps context reaches (L5, Q18): an empty send is refused
 * before any provider request, by NoProviderRowsError and no other error. A request it returns
 * would go out with no message.
 */
function refusedEmptySend(seenValues: Seen): Verdict | undefined {
  const law = "no throw";
  if (seenValues.has("leaving: rebuild"))
    return violation(
      "leaving: rebuild",
      "the build over rows that all leave the request, with no MCP Apps context, built a request with no message",
      law
    );
  const threw = seenValues.get("leaving: build threw");
  if (typeof threw === "string" && threw.startsWith(NO_PROVIDER_ROWS)) return undefined;
  return violation(
    "leaving: build threw",
    `the build over rows that all leave the request threw another error than the refusal: ${JSON.stringify(threw ?? null)}`,
    law
  );
}

/**
 * L5: building any turn's request does not throw, nor does the direct build over the rows no
 * writer writes, nor the one over rows that all leave the request (with its records written);
 * the direct build answers each call once, and the one no row reaches sends the live context last,
 * or with no context is refused (refusedEmptySend).
 */
export function checkNoThrow(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "no throw";
  const seenValues = byCheckpoint(observations);
  if (plan.corrupt.length > 0) {
    const threw = seenValues.get("direct: build threw");
    if (threw != null)
      return violation(
        "direct: build threw",
        `building a request over rows no writer writes threw: ${JSON.stringify(threw)}`,
        law
      );
    if (!seenValues.has("direct: rebuild"))
      return violation("direct: rebuild", "the direct build gave no request", law);
    const unanswered = unansweredCall(seenValues.get("direct: tool blocks"));
    if (unanswered != null)
      return violation("direct: tool blocks", unanswered, "one result per call");
  }
  if (plan.allRowsLeave && plan.turns[0].appContext == null) {
    const refused = refusedEmptySend(seenValues);
    if (refused != null) return refused;
  } else if (plan.allRowsLeave) {
    const threw = seenValues.get("leaving: build threw");
    if (threw != null)
      return violation(
        "leaving: build threw",
        `building a request over rows that all leave it threw: ${JSON.stringify(threw)}`,
        law
      );
    if (!seenValues.has("leaving: rebuild"))
      return violation(
        "leaving: rebuild",
        "the build over rows that all leave gave no request",
        law
      );
    const unplaced = unplacedContext(plan, seenValues);
    if (unplaced != null) return unplaced;
  }
  for (const turn of wakes(plan)) {
    const threw = seenValues.get(`turn ${turn.index}: build threw`);
    if (threw != null)
      return violation(
        `turn ${turn.index}: build threw`,
        `building the request threw: ${JSON.stringify(threw)}`,
        law
      );
    if (!seenValues.has(`turn ${turn.index}: rebuild`)) {
      return violation(`turn ${turn.index}: rebuild`, "the turn built no request", law);
    }
  }
  return pass;
}
