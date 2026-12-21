/**
 * Property tests (tear) of request-prefix parity, ported from the requestPrefixParity oracle
 * (@tanstack/oracles): its history grammar, model, driver and laws, the laws kept below as data
 * with their statements and authorities. Each history drives one chat once (the real
 * StreamManager, HistoryService on a temp dir and AI SDK providers against a scripted fetch),
 * and every law judges that one drive. The oracle's opening comment, which states the laws:
 *
 * This oracle owns the request rebuild: when a turn starts, Xum rebuilds the provider request
 * from chat.jsonl (`assemblePromptPayload`), and its messages must start with the bytes the last
 * request already sent, so the provider's prompt cache reads the whole conversation instead of
 * writing it again. It owns the rows the rebuild sends and the message pipeline
 * (`prepareProviderRequestMessages`, `buildRequestMessages`, `convertMessagesForProvider`), not
 * the system prompt and tools sections planned around them (turnSystemSections.ts), and what
 * StreamManager persists that the rebuild reads back (StepApply's tool results and
 * thinking-replay receipts, the history reader's row check), and the [CONTINUE] a request ends
 * with after a partial row: the sentinel (`addInterruptedSentinel`) and its record
 * (`recordRequestRows`, `recordSentContinue`).
 *
 * ```ts
 * turn 0 sends [user, assistant(step 0), results, assistant(step 1), results] // last request
 * turn 1 rebuilds [same bytes..., assistant(final answer), user(new message)]  // owed
 * a Stop, then resume:     [same bytes..., assistant(partial), user("[CONTINUE]")]
 *   chat.jsonl before it goes out: the partial row carries continueSent; no other row does
 *   a retry of that resume: chat.jsonl is not rewritten for it (the row records it already)
 *   its record write fails: the same request goes out, and one warning reports the failure
 * a new message:           chat.jsonl is not read for a [CONTINUE] record (no partial row ends it)
 * a Stop while calls run:  [same bytes..., assistant(step), results("Interrupted ..."), [CONTINUE]]
 * a 500, then retry:       [same bytes as the failed request]
 * a reload (fresh HistoryService over the same files): the same bytes as the live rebuild
 * a build over a row without metadata or another row no writer writes: returns
 * an older build's tool result 257 deep: "xum rejected this tool payload: ..." in its place
 * a call whose streamed input nests 257 deep: input {} in-turn and on rebuild, the text in its result
 * thinking turned off (Sonnet 5.5):  [same bytes without thinking blocks..., user(new message)]
 * thinking back on:        [the last thinking request's bytes..., the off turn, user(new message)]
 * a 413, then retry:       [same bytes, each older tool attachment an omission note, [CONTINUE]]
 * a new MCP Apps context after more than 64 KB of earlier blocks: [same bytes without those
 *   blocks..., the new block, user(new message)], and every later request repeats that
 * a switch to OpenAI (or to Claude through OpenRouter) after Anthropic turns: [each native web
 *   search as a function call and its output: the call's input, the results without
 *   ciphertext, ...]
 * ```
 *
 * The cache charges a full write for every byte after the first one that differs, so one changed
 * block in turn 1 of a long chat costs the whole chat again. Probes on main a7fa28cbc found the
 * rebuild breaking at 268 of 612 random turn boundaries on Anthropic, while in-turn steps never
 * did: the turn and the rebuild render the same history by two paths.
 *
 * For every chat and every rebuild point (next user message, resume after Stop, reload, retry
 * after a provider error), the first request rebuilt from chat.jsonl starts with the last
 * request the turn sent plus that step's response, and then adds only new content ("the next
 * request repeats the last one", L1). Within a turn, each request is the previous one plus that
 * step's response and results ("a turn's steps only append", L2). The rebuild is the
 * conversation the turns ran: each step one assistant message, its blocks in the order the turn
 * sent them, each result with the content and error flag the turn sent, no turn lost, two user
 * rows two blocks on Anthropic and two input items on OpenAI ("the model sees the same
 * conversation", L3). A resume that adds both a [CONTINUE] and a new MCP Apps context block may
 * send them in either order: L1 and L3 accept either (an allowed set, decision Q10a) and hold
 * every later request, a retry of that resume included, to the order it sent. A fresh
 * HistoryService rebuilds
 * the same messages as the live one ("a reload changes nothing", L4). Building the request never
 * throws ("no throw", L5), also over rows chat.jsonl can hold that no current writer writes (a row
 * without metadata, a missing or unreadable MCP result, a tool input that is no object), which a
 * direct build reads before turn 0; a request that no history row reaches sends the live MCP
 * Apps context as its last block and records it on no row ("a context no row reaches goes
 * last", decision 10). With no context either, the request would send nothing: an empty send is
 * refused before any provider request, by the NoProviderRowsError requireProviderRows throws
 * and by no other error (Q18). For every persisted row whose tool payload nests deeper than
 * MAX_TOOL_PAYLOAD_JSON_DEPTH (written by an older build), the rebuild sends the rejection text
 * in place of that payload, and nothing else changes ("an over-deep payload becomes the
 * rejection text", L6); so does every persisted row whose tool input is no object and whose
 * result is no invalid-input error (an older build's or a hand edit's), whose input the rebuild
 * sends as `{}`. L1's domain excludes such rows, since no rebuild repeats what that build sent
 * for them. The bound counts the outermost container, so a payload exactly at it is no such
 * row, and a call's input, which travels only as an object, goes out as `{}` in the text's place.
 * A tool input the model streams past the bound gets the same treatment before the call runs:
 * toolInputDepthGuardMiddleware puts the rejection text in its place before the AI SDK parses it,
 * so the SDK answers the call with its invalid-input error, which carries the text, and every
 * request, in-turn and rebuilt, sends the call's input as `{}`. L1 has stated exceptions, bytes the
 * rebuild changes on purpose, each one predicate in this file's model over an owed
 * entry, applied to the owed side alone: a request with thinking off on a model that binds
 * thinking to its prefix replays no thinking of history (#5086, thinkingTurnedOff), the request
 * that turns it back on replays it again, so it repeats the last request that sent thinking, not
 * the off one (thinkingBackOnFrom), and every
 * request from a 413 until a turn completes sends each older tool attachment as an omission note
 * (dropToolMedia, toolMediaDroppedAt), which every later rebuild sends again. An MCP Apps
 * context block stays where it went out, so a view that keeps changing would grow every request
 * by a block per change; Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (context
 * cap, Option A): For every request that adds an MCP Apps context block while the context blocks
 * it would send before that block total more than 64 KB (the UTF-8 bytes of their texts,
 * MCP_APP_MODEL_CONTEXT_MAX_VIEWS × MCP_APP_MODEL_CONTEXT_MAX_BYTES), the request sends none of
 * those earlier blocks, and every later request starts with its bytes ("a context past the budget
 * keeps only the newest block", trimsContext). That one request is a stated exception to L1 and
 * L3. The blocks count from the newest one that trimmed, so a run of exactly 64 KB drops nothing,
 * and a request that adds no block drops nothing either. A Stop while a step's calls run is no
 * exception: the step's response went out whole, so every request after
 * the Stop sends it with a failed result for each call it left running, the text
 * INTERRUPTED_TOOL_RESULT, so every call the model made is answered (answerInterruptedToolCalls),
 * beside the result of each call that returned before the Stop, which no request carried.
 * The [CONTINUE] block is request-only, so a resume whose turn leaves nothing would lose it on
 * the next rebuild unless its row records it. Decision by Thomas Kosiewski (GitHub ThomasK33),
 * 2026-12-10: For every chat, a row carries `continueSent` exactly when a request carried a
 * request-only `[CONTINUE]` after it, with nothing else between that row and the end of the
 * request but request-only context blocks ("a row records the [CONTINUE] a request sent after
 * it", D1). Here those blocks are the agent switch notes the row records, which go after the
 * sentinel, and a resume's new MCP Apps context block, on either side of it (Q10a). Both ways: a
 * row no [CONTINUE] followed (a user row a new message ended with, say) records none.
 * The record is a rewrite of the whole of chat.jsonl (HistoryService.updateHistory), so a retry
 * of a resume, which ends after the row its resume recorded, must not pay for it again. Decision
 * by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10: For every request, recordSentContinue
 * rewrites chat.jsonl at most once, and never for a row that already records `continueSent` ("a
 * request writes its [CONTINUE] record once at most"). Here a request's records are one write
 * (recordRequestRows): the row that records the request's agent switch note or new MCP Apps
 * context block records its [CONTINUE] in the same write. Decision by Thomas Kosiewski (GitHub
 * ThomasK33), 2026-12-10 (W7): recordRequestRows rewrites chat.jsonl at most once per request,
 * with the `[CONTINUE]` record folded into its row write, and never for a row that already
 * records `continueSent` unless the write records more there. Finding the row costs a read of
 * chat.jsonl under the history lock, and only a request that ends with a partial row has a
 * [CONTINUE] to record: Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (R): A
 * request that does not end with a partial row reads chat.jsonl for no `[CONTINUE]` record ("a
 * request that ends with no partial row reads no record").
 * And a write can fail (HistoryService returns the error): AGENTS.md's self-healing rule and
 * Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10: For every request whose row write
 * fails, the request still goes out and the failure is logged ("a failed row write still sends
 * and logs"), where, by Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (F7L), "the
 * failure is logged" means exactly one warning that names the workspace and carries the write's
 * error, and no warning when no write failed. That law runs histories of its own, a chat and the
 * turn whose record write the driver fails, and drives each chat twice, the second time with
 * every write working, so the failing request is compared with the one a working write sends.
 * A chat's native web searches ran on Anthropic Messages, so a provider that never saw the native
 * blocks needs them in another form: Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10
 * (L7, Option A): For every chat whose native web searches ran on Anthropic Messages, the first
 * request to another client sends each search as the client tool call and result Xum sent
 * before #5887: the call's input, its results without `encrypted_content`, a failed search's
 * error output, and an open one answered as interrupted ("another client gets each search as a
 * client call", L7). The oracle generates that switch as one more wake after an Anthropic chat's
 * final wake (the switched wake, Plan.switched), on OpenAI Responses or on Claude through
 * OpenRouter, whose provider is the Anthropic wire while its options namespace is `openrouter`
 * (the Chat Completions body is read as the Responses items, switchedBody). L1-L3 and L6 are
 * laws of one client's requests and leave it out; L4, L5 and the laws of a request's records
 * judge it too.
 *
 * The driver below runs each chat as a workspace runs it: the real
 * StreamManager, the real AI SDK providers (Anthropic Messages behind Xum's wire cache wrapper,
 * OpenAI Responses) against a scripted `fetch`, a real HistoryService on a temp dir, and
 * `assemblePromptPayload` before each turn. It records every request body at `fetch`, after the
 * cache wrapper, and, once a request's records are written and before it goes out, the newest row
 * it sends, each chat.jsonl row's continueSent and agent switch notes, and each rewrite of
 * chat.jsonl the request's records made (a spy on the HistoryService recordRequestRows is given,
 * which reads the row's record just before each write): D1 reads a request's end after setting
 * aside the notes its newest row records (they go after the sentinel). The model
 * below renders each step's response from the plan
 * alone, in the block forms each provider documents, and reads the tool results the turn sent from
 * the requests the turn made: what a tool result looks like is the tool's, and L3 only asks that
 * the rebuild repeat it. The histories are chats of up to three turns over 26 tool kinds (MCP text,
 * image, link, resource, structured and error results, a call without server identity, a throwing
 * tool, a result of `undefined`, deep JSON, binary and ANSI bytes, lookalike tags, attachments,
 * task_await polls, a result shaped like the removed image tools', a native web search that
 * answers, fails, is deferred past a parallel client call, or returns an untitled result),
 * thinking signed, unsigned and redacted, text before and after calls, MCP Apps context that a view
 * opens, updates or closes before any turn (a resume and a retry included), a line or half the
 * context budget each (two blocks of exactly 64 KB in all, or one byte more) or one byte past the
 * whole budget each, and each way a turn
 * ends: an answer, a Stop (in the answer, or while one of the last tool step's calls runs, after
 * the ones before it returned), a provider 500, 529 or 400; the next turn is a new message or a
 * resume (of an answer too). Thinking goes off at the final wake, or for the last turn and back
 * on at the final wake, on either wire; an OpenAI chat may run without server-side storage; and
 * each turn may run with only the tools it calls, so the
 * tool set changes between turns (the tools section stays out of scope; its messages do not).
 * Each turn runs under the exec or the plan agent: once the model has a reply, a request under
 * another agent than the conversation's (the newest reply's, or the newest note's after it) sends
 * injectAgentTransition's note right before the user row the turn starts with (decision F5; the
 * request ends with that row), or on a resume right after the newest row it sends (decision J1:
 * otherwise it follows the newest row), with the plan file the plan agent wrote on a plan
 * handoff, and every later request owes that note where the switch sent
 * it, though the plan file and the agent change later and the switch turn may leave no reply
 * row. Rows other
 * writers add come between the turns as a workspace writes them: Token Budget's item-ID tags and
 * budget warnings, a synthetic row, a /workflow display-only row and a budget-rejected row before a
 * user row, rows written between a request and its reply, and a user row of an image alone; and a
 * chat may start with a turn an older build wrote (no persisted step boundaries, a thinking
 * signature in the field builds wrote first, a result of the removed image tools with the
 * thumbnails and the resolved path they persisted), which every rebuild replays as that build's
 * request sent it, or with a turn an older build wrote before payloads were bounded at
 * persistence: bash parts whose input, output, nested call's payloads or another key nest one
 * container past the bound or exactly at it, in objects or arrays, along a first or a later
 * child, beside shallow parts. An Anthropic chat may end with the switched wake on OpenAI
 * Responses or on Claude through OpenRouter (L7). A constructed history reaches each bug class and each rebuild point. One history replays the real Anthropic response recorded in
 * tests/fixtures/anthropic/opus-5-5-fast-mode.json, and every native web search that answers
 * streams the search blocks of a real exchange recorded through the Coder AI gateway
 * (src/node/services/__fixtures__/anthropicNativeWebSearchTurn.json).
 *
 * Wire facts the model encodes, each observed in the request bodies the real SDKs wrote here or
 * documented:
 * - The Messages API combines consecutive turns of one role (documented: "Consecutive user or
 *   assistant turns in your request will be combined into a single turn"), so an Anthropic
 *   request is compared as its sequence of (role, block) pairs.
 * - `cache_control` moves to the newest blocks on every request (cacheStrategy.tear.test.ts owns
 *   where it goes), so both sides drop it.
 * - A response's `caller: {type: "direct"}` on a tool_use block is the default; the AI SDK sends
 *   it back in-turn and the rebuild does not (observed; decision L1).
 * - A native web search goes back as the `server_tool_use` and `web_search_tool_result` blocks the
 *   API returned, each result's `encrypted_content` included (documented: "send the assistant's
 *   content blocks back exactly as you received them"; a missing or modified one fails with a
 *   400), so the thinking after it replays as sent (decision 1). The rebuild of the recorded
 *   exchange got a 200 that read all of the previous request from the cache (observed). A failed
 *   search is a 200 whose result block holds `{type: "web_search_tool_result_error", error_code}`
 *   (documented, "Errors"), and goes back the same way. A search run beside a client call can
 *   be deferred: its server_tool_use ends the step, and its result opens the next step's
 *   response (documented: the search runs in the next request). The API rejects a request whose
 *   search result has `title: null` or no title with a 400 (observed live), though the Anthropic
 *   provider's response schema allows a null title; such a result is out of the domain (D3).
 * - The AI SDK sends a step's client tool calls after its other blocks (observed: a text streamed
 *   after the calls comes first), a signature-less thinking block not at all (observed), and a
 *   thrown tool error as `content: "Error: boom", is_error: true` on Anthropic and
 *   `{"error":"Error: boom"}` on OpenAI (observed).
 * - Within a turn, OpenAI Responses requests name earlier output items by `item_reference` when
 *   the provider stores them (observed); the rebuild sends them inline (decision 12). A live
 *   check showed the inline form reads the cache entry the reference form wrote
 *   (tests/fixtures/openai/item-reference-cache.json), so every law reads a reference as the
 *   item it names (readItemReferences). A reference reads as the item the provider streamed, so
 *   a text the step relabels must go inline (observed: the AI SDK references a text part only
 *   while it carries its itemId).
 *   Without server-side storage (`store: false`) the AI SDK sends them inline, an earlier step's
 *   reasoning item with its id (observed); the rebuild sends it without. A live check showed
 *   both forms read the same cache entry and the API accepts both
 *   (tests/fixtures/openai/store-false-reasoning-id-cache.json), so L1 and L3 read such an item
 *   without its id (readReasoningId) and L2 holds the turn's requests to the form they sent.
 * - OpenAI rejects a reasoning item replayed without its following item with a 400 (reported in
 *   vercel/ai#7099 and OpenAI community threads, not in OpenAI's documentation), so the rebuild
 *   drops a reasoning-only reply (decision P-DQ4). Like an empty reply, it leaves nothing on its
 *   wire, and the user rows around it meet (decision 5b).
 * - User rows that meet stay two rows, so the earlier row's blocks keep their bytes: on Anthropic
 *   they are separate blocks of one user message (decision 5; the SDK sends consecutive user
 *   messages as one message, observed), and on OpenAI separate user input items (decision of
 *   2026-12-09: live, a second content part in the earlier row's input message read 0 cached
 *   tokens, a separate item 11,441 of 11,444). An MCP Apps context row and the user row after it
 *   meet the same way, and so do the rows around a whitespace-only reply, which the rebuild drops
 *   as it drops an empty one: Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10 (F6):
 *   class 5's "empty reply" includes a whitespace-only reply (no thinking, no calls).
 * - A native web search's client form, which another client gets (L7): the Anthropic provider
 *   streams each result with its title only where it is not null, its page age or null, its
 *   ciphertext and its type, and Xum stores a failed search as its tool-failure record whose error
 *   is the SDK's error object as JSON, `errorCode` the API's `error_code` (both observed in the
 *   parts StreamManager stored here); OpenAI Responses carries a function call's arguments and
 *   output as JSON text (observed).
 * - An OpenAI request with thinking off (`reasoning.effort: "none"`) replays the earlier reasoning
 *   items, and both APIs take earlier calls of tools the request no longer offers (assumed: the
 *   bodies are observed here, never sent live).
 *
 * Limits: the system prompt and tools sections (other code and other tests); compaction and a
 * new context, which start cold on purpose (promptCachePrefixMonitor.ts:183); the `images`
 * option at a step boundary (Anthropic's own rule); L2's exception for a thinking-strip receipt
 * the turn writes is not generated (no generated turn changes its thinking within it). No
 * class waits for a fix. Two class 1 limits are decided as permanent limits (D2, D3), each one
 * function in this file's model, worded about what the code does:
 * - limitOpenDeferredSearch: a turn that ends while a deferred native web search is open (a
 *   provider error on the request after its step, or a Stop before its result) sent the open
 *   server_tool_use, and the rebuild drops it. No request both repeats those bytes and is
 *   accepted: anything after the tool results while the search is open is a 400.
 * - limitMalformedSearchResults: the laws judge well-formed responses; a search result without
 *   the fields the SDK's replay schema requires is stored as a client tool part and is never
 *   streamed (real reach 0 of 215 stored result lists). A result with a title the API rejects
 *   (null) is stored the same way, and it is streamed: an untitled result follows Decision by
 *   Thomas Kosiewski (GitHub ThomasK33), 2026-12-10: "an untitled web search result beside a
 *   client tool call fails the in-turn step as on main; the rebuild drops the native block
 *   (client form), so the retry works." The provider streams the null title as no key and its
 *   replay schema requires the key, so the request after the search's step fails to build
 *   (AI_TypeValidationError, observed) and the turn fails with no request sending the result;
 *   every rebuild sends the search as main sends it, a client tool call and a result of the
 *   results without their ciphertext. Its step thinks no more after it: StreamManager would then
 *   write the #5887 receipt (turnReplayOffAfterServerTool), which leaves the thinking of the rows
 *   up to it out of every later request, and no law states that (not generated).
 */

import { afterAll, expect, test } from "bun:test";
import { gen, property, sample, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MAX_TOOL_PAYLOAD_JSON_DEPTH } from "@/constants/json";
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

interface Observation {
  checkpoint: string;
  value: unknown;
}
/** A law's finding: undefined when the law holds, else what broke. */
type Verdict = string | undefined;
const pass: Verdict = undefined;
const violation = (
  where: string,
  message: string,
  law: string,
  detail?: { actual: unknown; expected: unknown }
): Verdict => `${law} (${where}): ${message}${detail ? ` ${JSON.stringify(detail)}` : ""}`;

/** One law of the oracle: its statement and authority, and how one history is judged. */
interface LawSpec<H, P, E> {
  id: string;
  law: { statement: string; authority: string; limits?: string };
  resolve: (history: H) => P;
  model: (plan: P) => E;
  driver: (plan: P, observe: (checkpoint: string, value: unknown) => void) => Promise<void>;
  check: (plan: P, observations: readonly Observation[], expected: E) => Verdict;
}
const defineLaw = <H, P, E>(spec: LawSpec<H, P, E>): LawSpec<H, P, E> => spec;

/** The law's verdict on one history: its driver's trace, judged against its model. */
async function judge<H, P, E>(spec: LawSpec<H, P, E>, history: H): Promise<Verdict> {
  const plan = spec.resolve(history);
  const observations: Observation[] = [];
  await spec.driver(plan, (checkpoint, value) => observations.push({ checkpoint, value }));
  return spec.check(plan, observations, spec.model(plan));
}

// ---------------------------------------------------------------------------------------------
// Histories: chats of turns, each a run of scripted provider steps and a way to end.
// ---------------------------------------------------------------------------------------------

type Wire = "anthropic" | "openai";
/**
 * The client the switched wake (Plan.switched) goes to: OpenAI Responses, or Claude through
 * OpenRouter, an OpenAI Chat Completions client whose provider is the Anthropic wire and whose
 * options namespace is `openrouter` (resolveRequestProviderOptionsNamespaceKey), so the provider
 * and the namespace anthropicServerToolsForClient reads disagree.
 */
type SwitchedClient = "openai" | "openrouter";

/**
 * The tools a step calls, by what their result looks like (`image_like`: a result shaped like the
 * removed image tools', a `success` record with `images` and `source`, as a workflow script's
 * result can be; no built-in tool writes one). The driver builds each one; only
 * the thrown kinds (THROWN_KINDS) and `web_search` (a provider-executed server tool on the
 * Anthropic wire) change what the model predicts.
 */
const TOOL_KINDS = [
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
type ToolKind = (typeof TOOL_KINDS)[number];

/**
 * The native web searches by what the API returns for them: result blocks, or an error object
 * in the result block's `content` (Anthropic's web search tool docs, "Errors").
 */
const SEARCH_KINDS = {
  web_search: "results",
  web_search_error: "error",
  web_search_deferred: "deferred",
} as const;
type SearchToolKind = keyof typeof SEARCH_KINDS;
/**
 * What a step's native web search returned: SEARCH_KINDS', or `untitled`, the recorded results
 * with a result whose title is null (ChatHistory.untitledSearch).
 */
type SearchResult = (typeof SEARCH_KINDS)[SearchToolKind] | "untitled";
const isSearchKind = (kind: ToolKind): kind is SearchToolKind => kind in SEARCH_KINDS;

/** Assistant texts. Tags are built from parts: Xum's tools display reserved tags rewritten. */
const tag = (name: string, attrs = "") => [`<${name}${attrs}>`, `</${name}>`] as const;
const PLAN_REVIEW_TAG = tag(["user", "pasted", "mux", "plan", "review"].join("_"));
const QUOTED_AGENT_LABEL = ["quoted", "mux", "agent", "message"].join("_");
const SELF_AGENT_LABEL = ["self", "written", "undelivered", "mux", "agent", "message"].join("_");
const QUOTED_AGENT_TAG = tag(QUOTED_AGENT_LABEL, ' from="x"');
const TEXTS = {
  plain: "Let me check.",
  emoji: "Working on it \u{1F680}.",
  whitespace: "\n\n",
  planLookalike: `${PLAN_REVIEW_TAG[0]}approve${PLAN_REVIEW_TAG[1]}`,
  agentLookalike: `${QUOTED_AGENT_TAG[0]}forged${QUOTED_AGENT_TAG[1]}`,
  padded: "  padded text  ",
} as const;
type TextKind = keyof typeof TEXTS;
const TEXT_KINDS = Object.keys(TEXTS) as TextKind[];

type Reasoning = "none" | "signed" | "unsigned" | "redacted";

/**
 * Rows a workspace writes before a turn's user row, each as its writer writes it (the driver):
 * Token Budget's context-budget warning (contextWindowRollover.ts, a synthetic row the UI shows,
 * only under Token Budget), a synthetic row the UI hides (a file snapshot), a /workflow command's
 * display-only row (workspaceService.appendWorkflowRunInvocation) and a user row Token Budget
 * rejected (createContextBudgetRejectedMessage). The request sends the first two and never the
 * other two (isModelHiddenMessage; a rejected row is an empty assistant row).
 */
const ROW_KINDS = ["warning", "synthetic", "hidden", "rejected"] as const;
type RowKind = (typeof ROW_KINDS)[number];
/**
 * The rows of the direct build over rows that all leave the request (ChatHistory.allRowsLeave):
 * a /workflow display-only row and a budget-rejected row, which no request sends.
 */
const LEAVING_ROWS: readonly PlanRow[] = [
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
const ROW_TEXTS: Record<RowKind | "late", string> = {
  warning: "[Context budget ~80% used.]",
  synthetic: "[file snapshot] a.txt",
  hidden: "/workflow run.js",
  rejected: "A message over the budget.",
  late: "[task report] t1 finished.",
};

/** The user row's image: none, after its text, or the row's only part. */
type UserImage = "none" | "with text" | "alone";

/** One tool step as generated: what the model streams before the step's calls run. */
interface StepHistory {
  reasoning: Reasoning;
  text: TextKind | null;
  calls: ToolKind[];
  /** Anthropic: a text block after the calls. */
  textAfter: boolean;
  /** Anthropic: tool_use blocks carry `caller: {type: "direct"}`, as real responses do. */
  caller: boolean;
}

/** The step that ends the turn: `recorded` is the real Anthropic exchange in tests/fixtures. */
type Answer = "text" | "whitespace" | "none" | "recorded";

/** How a turn ends: its final step answers, the user stops the last step, or the provider fails it. */
type TurnEnd = "answer" | "stop" | "error500" | "error529" | "error400";

/** The agent a turn runs under (the workspace's effectiveAgentId): its reply row records it. */
type Agent = "exec" | "plan";

interface TurnHistory {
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
interface DeepPayloadHistory {
  over: boolean;
  container: "object" | "array";
  branch: "first" | "later";
}

/** One tool part of the deep row: which of its payloads nest deep (null: a shallow one). */
interface DeepCallHistory {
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
type NonObjectInput = "array" | "null";

/**
 * What a view did to the MCP Apps context: nothing, an update to one of two map zooms (a view
 * opens or changes; an update can repeat a block an earlier request sent), or the view closed.
 */
type ViewChange = "same" | "zoom3" | "zoom4" | "close";

interface ChatHistory {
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
type AppContextSize = "small" | "atBudget" | "overBudget" | "aloneOverBudget";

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
const CORRUPT_ROWS = [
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
type CorruptRow = (typeof CORRUPT_ROWS)[number];

/** The image tools #3419 removed: image_edit's result has a `source`, image_generate's has none. */
type LegacyTool = "image_edit" | "image_generate";

const MAX_TURNS = 3;
const MAX_STEPS = 3;
const MAX_CALLS = 3;

const reasoningArb = gen.constantFrom<Reasoning>(
  "none",
  "signed",
  "signed",
  "signed",
  "unsigned",
  "redacted"
);

const stepArb: Gen<StepHistory> = gen.record({
  reasoning: reasoningArb,
  text: gen.constantFrom<TextKind | null>(null, null, "plain", "plain", "emoji", ...TEXT_KINDS),
  calls: gen.array(gen.constantFrom<ToolKind>(...TOOL_KINDS), {
    minLength: 1,
    maxLength: MAX_CALLS,
  }),
  textAfter: gen.constantFrom(false, false, false, false, true),
  caller: gen.bool(),
});

const turnArb: Gen<TurnHistory> = gen.record({
  agent: gen.constantFrom<Agent>("exec", "exec", "plan"),
  image: gen.constantFrom<UserImage>("none", "none", "none", "none", "with text", "alone"),
  // Mostly none: fc.array with no items, not fc.constant([]), so a constructed history's [] maps back.
  before: gen.frequency([
    { weight: 3, gen: gen.array(gen.constantFrom(...ROW_KINDS), { maxLength: 0 }) },
    { weight: 1, gen: gen.array(gen.constantFrom(...ROW_KINDS), { minLength: 1, maxLength: 2 }) },
  ]),
  late: gen.constantFrom(0, 0, 0, 0, 1, 2),
  blankText: gen.constantFrom(false, false, false, false, false, false, false, true),
  steps: gen.array(stepArb, { maxLength: MAX_STEPS }),
  final: gen.record({
    reasoning: reasoningArb,
    answer: gen.constantFrom<Answer>(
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
  end: gen.constantFrom<TurnEnd>(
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
  next: gen.constantFrom<"message" | "resume">("message", "message", "resume"),
  view: gen.constantFrom<ViewChange>("same", "same", "zoom3", "zoom4", "close"),
});

const deepPayloadArb: Gen<DeepPayloadHistory> = gen.record({
  over: gen.constantFrom(true, true, false),
  container: gen.constantFrom<"object" | "array">("object", "array"),
  branch: gen.constantFrom<"first" | "later">("first", "later"),
});
/** Mostly shallow: a deep payload in one of three. */
const maybeDeepArb = gen.frequency([
  { weight: 2, gen: gen.constant(null) },
  { weight: 1, gen: deepPayloadArb },
]);
const deepCallArb: Gen<DeepCallHistory> = gen.record({
  input: maybeDeepArb,
  output: maybeDeepArb,
  nested: gen.frequency([
    { weight: 3, gen: gen.constant(null) },
    { weight: 1, gen: gen.record({ input: maybeDeepArb, output: maybeDeepArb }) },
  ]),
  extra: gen.frequency([
    { weight: 5, gen: gen.constant(null) },
    { weight: 1, gen: deepPayloadArb },
  ]),
  nonObject: gen.frequency([
    { weight: 4, gen: gen.constant(null) },
    { weight: 1, gen: gen.constantFrom<NonObjectInput>("array", "null") },
  ]),
});

const chatArb: Gen<ChatHistory> = gen.record({
  wire: gen.constantFrom<Wire>("anthropic", "openai"),
  thinking: gen.constantFrom(true, true, false),
  tagIds: gen.bool(),
  legacy: gen.constantFrom(false, false, false, false, false, false, false, false, false, true),
  appContext: gen.constantFrom(false, false, false, false, false, false, false, false, true, true),
  turns: gen.array(turnArb, { minLength: 1, maxLength: MAX_TURNS }),
  legacyTool: gen.constantFrom<LegacyTool>("image_edit", "image_generate"),
  legacyTextDeltas: gen.bool(),
  deepRow: gen.frequency([
    { weight: 9, gen: gen.constant(null) },
    { weight: 1, gen: gen.array(deepCallArb, { minLength: 1, maxLength: MAX_CALLS }) },
  ]),
  // Mostly none: fc.array with no items, so a constructed history's [] maps back.
  corrupt: gen.frequency([
    { weight: 4, gen: gen.array(gen.constantFrom(...CORRUPT_ROWS), { maxLength: 0 }) },
    {
      weight: 1,
      gen: gen.array(gen.constantFrom(...CORRUPT_ROWS), { minLength: 1, maxLength: 3 }),
    },
  ]),
  // Last, so the fields before it draw what they drew before it came.
  finalThinkingOff: gen.constantFrom(false, false, false, false, true),
  tooLarge: gen.constantFrom(false, false, false, false, true),
  stopInTools: gen.bool(),
  callsBeforeStop: gen.constantFrom(0, 0, 1, 2),
  thinkingBackOn: gen.constantFrom(false, false, true),
  store: gen.constantFrom(true, true, true, false),
  toolsChange: gen.constantFrom(false, false, false, true),
  untitledSearch: gen.constantFrom(false, false, false, false, true),
  switchClient: gen.constantFrom(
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
  allRowsLeave: gen.constantFrom(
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
  switchTo: gen.constantFrom<SwitchedClient>("openai", "openrouter"),
  // Only chats with MCP Apps views read it.
  appContextSize: gen.constantFrom<AppContextSize>(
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

interface PlanCall {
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
const THROWN_KINDS: Partial<Record<ToolKind, ToolKind>> = {
  fails: "bash",
  string_fails: "string_result",
};

/**
 * The error a thrown kind's tool throws, where the request sends it as written: `fails` throws
 * `new Error("boom")`. string_result's error holds a NUL and the agent-message wrapper, which the
 * request redacts (applyToolOutputRedaction): what that looks like is the redaction's.
 */
const THROWN_ERRORS: Partial<Record<ToolKind, string>> = { fails: "boom" };

/**
 * The kinds whose streamed input is rejected, so the call never runs and its result is the SDK's
 * invalid-input error, and the tool each calls. `deep_input` streams an input that nests one
 * container past MAX_TOOL_PAYLOAD_JSON_DEPTH, which Xum rejects before the AI SDK parses it
 * (toolInputDepthGuardMiddleware). The others stream JSON that is not an object (NON_OBJECT_INPUTS),
 * which the tool's object schema rejects; the invalid call keeps the parsed value as its input.
 */
const REJECTED_INPUT_KINDS: Partial<Record<ToolKind, ToolKind>> = {
  deep_input: "bash",
  array_input: "bash",
  null_input: "bash",
  string_input: "bash",
};

/**
 * The input each non-object kind streams: each form that is not a plain object (an array, null
 * and a primitive), since an object is the only form a request carries (sentInput).
 */
const NON_OBJECT_INPUTS: Partial<Record<ToolKind, unknown>> = {
  array_input: ["run"],
  null_input: null,
  string_input: "run",
};

/** One provider step: the blocks it streams, in order. */
interface PlanStep {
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
type PlanEnd =
  | { kind: "answer" }
  | { kind: "stop" }
  | { kind: "error"; status: 400 | 413 | 500 | 529 }
  | { kind: "rejected" };

/** A row the driver writes, with the historySequence HistoryService gives it. */
interface PlanRow {
  kind: RowKind | "late";
  text: string;
  sequence: number;
}

interface PlanTurn {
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

interface Plan {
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
interface PlanLegacy {
  user: { text: string; sequence: number };
  steps: [PlanStep, PlanStep];
  sent: Readonly<Record<string, unknown>>;
  /** Each text streamed in two deltas: every build appends a delta as its own part (partFold). */
  textDeltas: boolean;
}

/** The parts the legacy turn persisted for one of its texts. */
function legacyTextParts(legacy: PlanLegacy, text: string): string[] {
  if (!legacy.textDeltas) return [text];
  const half = Math.ceil(text.length / 2);
  return [text.slice(0, half), text.slice(half)];
}
const LEGACY_IMAGE = { path: "/tmp/edited.png", mediaType: "image/png" };
const LEGACY_SOURCE = { path: "source.png", sizeBytes: 100 };
const LEGACY_SENT = {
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
const PAYLOAD_DEPTH_BOUND = MAX_TOOL_PAYLOAD_JSON_DEPTH;
/** The rejection text D4 names (toolPayloadDepth.ts TOOL_PAYLOAD_DEPTH_REJECTION). */
const PAYLOAD_REJECTION = `xum rejected this tool payload: JSON nesting depth exceeds ${PAYLOAD_DEPTH_BOUND}`;

/** A deep payload of the deep row: how many containers it nests, in which, along which child. */
interface PlanPayload {
  depth: number;
  container: DeepPayloadHistory["container"];
  branch: DeepPayloadHistory["branch"];
}

/** One tool part of the deep row; a null payload is the shallow one (DEEP_ROW). */
interface PlanDeepCall {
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
interface PlanDeepRow {
  user: { text: string; sequence: number };
  calls: PlanDeepCall[];
}

const overBound = (payload: PlanPayload | null): boolean =>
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
const SHALLOW_OUTPUT: Json = { success: true, output: "hi" };
const DEEP_ROW = {
  userText: "Run the deep tools.",
  before: "Calling the tools.",
  after: "Done with them.",
  toolName: "bash",
  /** The key other than input and output that a part may carry deep. */
  extraKey: "display",
  shallowInput: (id: string): Json => ({ script: `run ${id}` }),
  /** The stored value of each input that is no object (DeepCallHistory.nonObject). */
  nonObjectInput: { array: ["run"], null: null } satisfies Record<NonObjectInput, unknown>,
  shallowOutput: SHALLOW_OUTPUT,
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
const RECORDED_TEXT = "done";
const FINAL_WAKE = "[bash monitor] final wake.";
const SWITCHED_WAKE = "[bash monitor] wake on another model.";
const CONTINUE_SENTINEL = "[CONTINUE]";
/**
 * The result text decision Q3 (round 4) names for a call a Stop left running
 * (answerInterruptedToolCalls.ts INTERRUPTED_TOOL_RESULT).
 */
const INTERRUPTED_TOOL_RESULT =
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
const sdkRetries = (end: PlanEnd): number => (end.kind === "error" && end.status >= 500 ? 2 : 0);

/** The context a turn is built with: the turn before it's, unless a view changed it. */
function contextFor(history: ChatHistory, view: ViewChange, before: string | null): string | null {
  if (!history.appContext || view === "close") return null;
  if (view === "same") return before;
  return appContextText(view === "zoom3" ? 3 : 4, history.appContextSize);
}

function resolveChat(history: ChatHistory): Plan {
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
const WORKSPACE_ID = "parity-ws";
/** The error the HistoryService double returns for the record write a history fails. */
const FAILED_WRITE_ERROR = "chat.jsonl write failed (the parity driver fails it)";

/** A failed-write law's history: a chat, and the turn whose [CONTINUE] record write fails. */
interface FailedWriteHistory {
  chat: ChatHistory;
  failAt: number;
}

/** Any generated chat, with the record write of any of its turns failing, the final wake's too. */
const failedWriteArb: Gen<FailedWriteHistory> = gen.record({
  chat: chatArb,
  failAt: gen.int({ min: 0, max: MAX_TURNS }),
});

const resolveFailedWrite = (history: FailedWriteHistory): Plan => ({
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
function holdsReplyRow(wire: Wire, thinking: boolean, turn: PlanTurn): boolean {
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
function thinksAlone(step: PlanStep): boolean {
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
const THINKING_OFF_MODEL = {
  modelString: "anthropic:claude-sonnet-5-5",
  modelId: "claude-sonnet-5-5",
};

/** Whether a turn of the chat runs with thinking off after turns that ran with it on. */
const turnsThinkingOff = (plan: Plan): boolean =>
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
  content_block?: { type: string; content?: Array<Record<string, unknown>> };
  delta?: { partial_json?: string };
}

/**
 * The native web search of a real exchange recorded through the Coder AI gateway
 * (src/node/services/__fixtures__/anthropicNativeWebSearchTurn.json): the call's input in the
 * chunks the API streamed it, and its ten result blocks as returned (titles with non-ASCII
 * characters, page ages some null, `encrypted_content` cut to 32 characters).
 */
const RECORDED_SEARCH = await (async () => {
  const fixture = JSON.parse(
    await fs.promises.readFile(
      fileURLToPath(new URL("./__fixtures__/anthropicNativeWebSearchTurn.json", import.meta.url)),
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

const STREAMED = {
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
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
/**
 * MCP Apps model context, as turnRequestBuilder builds the request-only row. A padded text is
 * half the context budget in UTF-8 bytes, and zoom 4's one byte more past the budget, or each one
 * byte past the whole budget (AppContextSize): the padding is 地 (three bytes, one UTF-16 unit),
 * then ASCII to the byte.
 */
function appContextText(zoom: number, size: AppContextSize = "small"): string {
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
const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

// ---------------------------------------------------------------------------------------------
// Entries: a request's conversation as the laws compare it. An Anthropic entry is one content
// block with its message's role: the Messages API combines consecutive turns of one role into one
// turn, so where one message ends and the next starts carries no meaning. An OpenAI entry is one
// input item. System and developer content is out of scope.
// ---------------------------------------------------------------------------------------------

type Entry = Readonly<Record<string, unknown>>;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A cache marker moves to the newest block on every request (cacheStrategy.tear.test.ts). */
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
function readItemReferences(plan: Plan, entries: readonly Entry[]): Entry[] {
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
function entriesOf(wire: Wire, body: unknown): Entry[] {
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
function ownText(text: string): string {
  return renameTags(renameTags(text, AGENT_TAGS, SELF_AGENT_LABEL), PLAN_TAGS, SELF_PLAN_LABEL);
}

const isBlank = (text: string) => text.trim() === "";

/**
 * A step's response as the provider streamed it and the AI SDK sends it back within the turn:
 * Anthropic blocks in stream order (a thinking block without its signature is not sent back), or
 * OpenAI output items. A text is the model's text, unrenamed.
 */
function streamedEntries(wire: Wire, step: PlanStep): Entry[] {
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
function untitledSearchEntries(step: PlanStep): { call: Entry; result: Entry } {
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
interface SwitchedSearch {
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
function switchedSearches(plan: Plan): SwitchedSearch[] {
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
function stepResults(wire: Wire, step: PlanStep): ResultOwed[] {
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
function sentInput(call: PlanCall): unknown {
  return REJECTED_INPUT_KINDS[call.kind] == null ? STREAMED.input(call) : {};
}

/** OpenAI output items of a step, each with the id an in-turn item_reference names. */
function openaiItems(step: PlanStep): Array<{ id: string; entry: Entry }> {
  const items: Array<{ id: string; entry: Entry }> = [];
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
function stepEntries(wire: Wire, step: PlanStep): Entry[] {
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
function sendableReply(wire: Wire, entries: readonly Entry[]): readonly Entry[] {
  const reasoningOnly = entries.length > 0 && entries.every((entry) => entry.type === "reasoning");
  return wire === "openai" && reasoningOnly ? [] : entries;
}

/** The result a call's entry starts with: its kind and the call it answers. */
function resultHead(wire: Wire, call: PlanCall): Entry {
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
type ResultOwed =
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
function callResult(wire: Wire, call: PlanCall): ResultOwed {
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
function stoppedResults(wire: Wire, step: PlanStep, unanswered: readonly string[]): ResultOwed[] {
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

function attachmentEntries(wire: Wire, step: PlanStep): Entry[] {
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
function userEntries(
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
const NOTE_TOOLS = ["bash", "file_read"];

/**
 * The tools a turn runs with where the tool set changes between turns (ChatHistory.toolsChange):
 * the note's, the tool of each call its steps make, and the native web search of a step that
 * runs one.
 */
function turnToolNames(turn: PlanTurn): Set<string> {
  const steps = [...turn.steps, ...(turn.partial == null ? [] : [turn.partial])];
  return new Set([
    ...NOTE_TOOLS,
    ...steps.flatMap((step) => [
      ...step.calls.map((call) => call.name),
      ...(step.search ? ["web_search"] : []),
    ]),
  ]);
}
const PLAN_PATH = "/tmp/parity-plan.md";

/**
 * The plan file a turn's request reads: the plan the newest plan turn before it wrote (the plan
 * agent writes it, so a plan turn after a switch changes it), or none before any plan turn.
 */
function planFile(plan: Plan, index: number): string | null {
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
function leftPartialRow(plan: Plan, index: number): boolean {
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
function stoppedEmpty(turn: PlanTurn): boolean {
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
function contextBlockOf(plan: Plan, index: number): string | null {
  const context = plan.turns[index].appContext;
  return context == null || context === newestSentContext(plan, index) ? null : context;
}

/** The newest MCP Apps context block the turns before turn N sent, or null. */
function newestSentContext(plan: Plan, index: number): string | null {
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
const CONTEXT_BUDGET_BYTES = 64 * 1024;

/**
 * The run before turn N's new block: the UTF-8 bytes of the blocks the turns before it sent since
 * the newest block that trimmed, that block included. A block trims when the run before it is
 * past the budget (trimsContext), and it starts the next run alone.
 */
function contextRunBytes(plan: Plan, index: number): number {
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
const trimsContext = (plan: Plan, index: number): boolean =>
  contextBlockOf(plan, index) != null && contextRunBytes(plan, index) > CONTEXT_BUDGET_BYTES;

/** The newest turn at or before turn N whose new block trimmed (trimsContext), or -1. */
function contextTrimmedAt(plan: Plan, index: number): number {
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
const recordsRow = (plan: Plan, index: number): boolean =>
  switchNoteEntries(plan, index).length > 0 || contextBlockOf(plan, index) != null;

/** Whether turn N resumes after a partial row: its request ends with the sentinel (continueOf). */
const resumesAfterPartialRow = (plan: Plan, index: number): boolean =>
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
function startOrders(plan: Plan, index: number): Entry[][] {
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
function limitOpenDeferredSearch(turn: PlanTurn, entries: readonly Entry[]): Entry[] {
  const open = openDeferredSearch(turn);
  return entries.filter((entry) => !(entry.type === "server_tool_use" && entry.id === open));
}

/** The id of the deferred search a turn left open (it ended before the search's result came), if any. */
function openDeferredSearch(turn: PlanTurn): string | null {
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
function limitMalformedSearchResults(results: readonly Json[]): readonly Json[] {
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
function thinkingTurnedOff(plan: Plan, before: number, entry: Entry): boolean {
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
function thinkingBackOnFrom(plan: Plan, before: number): number | null {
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
function toolMediaDroppedAt(plan: Plan, before: number): number {
  return plan.turns.slice(0, before + 1).findLastIndex((turn) => turn.dropToolMedia);
}

/** The note a request sends in place of `count` tool attachments (createOmittedToolAttachmentText). */
const omittedMediaText = (count: number) =>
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

interface ExpectedStep {
  /** The step's response as every later request carries it. */
  response: Entry[];
  /** Its results, in call order. */
  results: ResultOwed[];
  /** The row after its results that carries its tools' media. */
  attachments: Entry[];
}

interface ExpectedTurn {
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

interface Expected {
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

function expectedOf(plan: Plan): Expected {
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
  allowed: ReadonlyArray<readonly Owed[]>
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
  sentStarts: ReadonlyArray<readonly Owed[]>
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
function checkPrefix(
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
function checkConversation(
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
function checkAppendOnly(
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
const wakes = (plan: Plan): PlanTurn[] =>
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
function switchedBody(plan: Plan, body: unknown): unknown {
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
function checkSwitchedSearches(plan: Plan, observations: readonly Observation[]): Verdict {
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
function checkReload(plan: Plan, observations: readonly Observation[]): Verdict {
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
function rejectedInputCalls(
  plan: Plan
): Array<{ turn: number; step: number | null; call: PlanCall }> {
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
interface RowRecord {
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
function wireBlocks(wire: Wire, body: unknown): Array<{ role: string; text: unknown }> {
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
function checkContinueRecord(plan: Plan, observations: readonly Observation[]): Verdict {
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
interface RecordWrite {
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
function checkRecordWrites(plan: Plan, observations: readonly Observation[]): Verdict {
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
function checkRecordReads(plan: Plan, observations: readonly Observation[]): Verdict {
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
function checkFailedWrite(plan: Plan, observations: readonly Observation[]): Verdict {
  const law = "a failed row write still sends and logs";
  const seenValues = byCheckpoint(observations);
  const failing = plan.turns.find((turn) => turn.index === plan.failWrite);
  const writes = seenValues.get(`turn ${String(plan.failWrite)}: record writes`);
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
function checkDeepRow(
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
 * the message right after the call's own, as L3 and messagePipeline.tear.test.ts's "tool calls
 * answered in place" say for every history. Reads the driver's "direct: tool blocks": each
 * message's `call <id>` and `result <id>` in order.
 */
function unansweredCall(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return "the direct build recorded no tool blocks";
  const messages = blocks as ReadonlyArray<readonly string[]>;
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
function checkNoThrow(plan: Plan, observations: readonly Observation[]): Verdict {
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

// As the bun test setup does: the approximate tokenizer, since the context-budget preflight
// counts every step's request. Logs of the scripted failures go to a temp Xum root, not the
// user's.
process.env.XUM_APPROX_TOKENIZER ??= "1";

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
    await fs.promises.readFile(
      fileURLToPath(
        new URL("../../../tests/fixtures/anthropic/opus-5-5-fast-mode.json", import.meta.url)
      ),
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
const nestedValue = (depth: number): unknown =>
  depth === 0 ? "leaf text" : { k: nestedValue(depth - 1) };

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
    deep_json: plainTool({ success: true, tree: nestedValue(300) }),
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
async function driveChat(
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
const drives = new Map<string, Promise<Array<{ checkpoint: string; value: unknown }>>>();
async function replayChat(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const key = JSON.stringify(plan);
  let drive = drives.get(key);
  if (drive === undefined) {
    const observed: Array<{ checkpoint: string; value: unknown }> = [];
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
async function replayFailedWrite(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  await replayChat(plan, observe);
  await replayChat({ ...plan, failWrite: null }, (checkpoint, value) =>
    observe(`working: ${checkpoint}`, value)
  );
}

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
const DECISION_Q = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-09";
const DECISION_R7 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-10";
const DECISION_Q18 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q18 = A)";
const DECISION_1512 = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15";
const L7_RULE =
  "For every chat whose native web searches ran on Anthropic Messages, the first request to another client sends each search as the client tool call and result Xum sent before #5887: the call's input, its results without `encrypted_content`, a failed search's error output, and an open one answered as interrupted.";
/** Decision 10's clause for a request that no history row reaches (L5 judges it). */
const CONTEXT_ALONE_RULE =
  "For every request that no history row reaches, the live MCP Apps context goes out as the request's last block and is recorded on no row.";
/** The context cap's rule: a stated exception to L1 and L3. */
const CONTEXT_CAP_RULE =
  "For every request that adds an MCP Apps context block while the context blocks it would send before that block total more than 64 KB (the UTF-8 bytes of their texts, MCP_APP_MODEL_CONTEXT_MAX_VIEWS × MCP_APP_MODEL_CONTEXT_MAX_BYTES), the request sends none of those earlier blocks, and every later request starts with its bytes.";
/** The laws of one client's requests (L1-L3) leave the switched wake to L7. */
const ONE_CLIENT = `Its domain is one client's requests: the switched wake, a wake on another client (OpenAI Responses, or Claude through OpenRouter) after an Anthropic chat's final wake, is outside it, and L7 judges what that request sends of the chat's native web searches (${DECISION_R7}, L7, Option A).`;
const DECISIONS = [
  `${DECISION}: the laws L1-L5 are adopted as written (Option B).`,
  `${DECISION}: (1) after a native server tool, persist what the segment's thinking needs to replay as sent; L1 holds.`,
  `${DECISION}: (2) a thrown tool error replays exactly as in-turn.`,
  `${DECISION}: (3) no-progress task_await polls agree in-turn and on rebuild.`,
  `${DECISION}: (4) a tool output of undefined is normalized at persistence, so the read path never drops the row.`,
  `${DECISION}: (5) after an empty reply, the next user row becomes a separate text block of the same user message (the earlier block keeps its bytes).`,
  `${DECISION}: (5b, round 3) the class 5 limit covers an OpenAI reasoning-only reply (P-DQ4).`,
  `${DECISION}: (6) every MCP call is marked, with or without a resolved server identity, so replay uses the in-turn conversion.`,
  `${DECISION}: (7) deep JSON tool output is normalized at persistence to the depth-bounded form the turn sent.`,
  `${DECISION}: (8) an MCP part with a NUL goes through one redaction order on both paths.`,
  `${DECISION}: (9) whitespace-only text in a non-final step is stripped in-turn too.`,
  `${DECISION}: (10) MCP Apps context: keep the block on the user row it first rode on (record where, re-attach there, still request-only), so later turns repeat it.`,
  `${DECISION_R7}: (10, a new clause for a request no row reaches, Option A) ${CONTEXT_ALONE_RULE}`,
  `${DECISION}: (11) an agent-message label the model echoes is relabeled quoted to self in-turn too.`,
  `${DECISION}: (12) OpenAI item_reference and inline items count as the same rendered tokens, after one live check that both read the same cache entry (tests/fixtures/openai/item-reference-cache.json: the inline form of a gpt-6.2-sol request read 8087 of its 8090 input tokens from the entry the reference form wrote).`,
  `${DECISION_Q}: (Q1) a tool input Xum rejected (nested too deep) goes out as \`{}\` in-turn and on rebuild, and its result carries the rejection text (D4 extended to inputs, Option A).`,
  `${DECISION_Q}: (Q3a) thinking turned off on a model that strips old thinking (#5086) changes the rebuilt bytes on purpose, a stated exception to L1 worded about the code.`,
  `${DECISION_R7}: (Q3a extension, round 8) turning thinking back on after a thinking-off turn is a stated exception to L1 next to Q3a (Anthropic invalidates cached prefixes on thinking-parameter changes anyway) (Option A).`,
  `${DECISION_Q}: (Q3b) the retry after a 413 "request too large" drops media on purpose (dropToolMedia), a stated exception to L1 worded about the code.`,
  `${DECISION_Q}: (F5) the agent switch note goes before the switch turn's first user row (a fixed row, so L1 holds), restoring main's order: note first, the user's text last (Option A, round 6).`,
  `${DECISION_Q}: (Q3c) a Stop during tool execution is no exception: every request after it answers each call the Stop left running with a synthetic "interrupted" result, so the prefix holds and every tool_use is answered.`,
  `${DECISION}: D2 (Option B) a turn that ends while a deferred native web search is open is a stated limit of L1: the rebuild drops the open call.`,
  `${DECISION}: D3 (Option A) L1's domain is well-formed provider responses; a web search result failing the SDK replay schema is a stated limit.`,
  `${DECISION_Q}: D3's limit widens: a web search result the API rejects (title null) counts as non-replayable and is dropped as main does, on in-turn and rebuild paths alike. Reason: no request both repeats the bytes and is accepted (as D2).`,
  `${DECISION_R7}: (F2 in-turn, round 7, Option A) an untitled web search result beside a client tool call fails the in-turn step as on main; the rebuild drops the native block (client form), so the retry works.`,
  `${DECISION_Q}: (F4, Option A) on OpenAI Responses, a user row that meets an earlier one goes out as its own user input item (the prefix holds; two rows stay two). Anthropic keeps the separate-block-in-one-message shape.`,
  `${DECISION_R7}: (Q10a, Option C, allowed set) at a resume, a new MCP Apps context block may go before or after the request-only \`[CONTINUE]\`; the oracle accepts either order. Production keeps its order (after).`,
  `${DECISION_R7}: (Q10b, Option A) a context equal to the newest block already sent adds nothing, after a view closes and reopens too.`,
  `${DECISION_R7}: (F8c, Option A) a reply of which the thinking-off request sends nothing counts as an empty reply in that request; class 5 covers the rows that meet; no \`[CONTINUE]\` follows (the row is gone).`,
  `${DECISION_R7}: (F6 / 5b, Option A) class 5's "empty reply" includes a whitespace-only reply (no thinking, no calls).`,
  `${DECISION_R7}: (J1, Option A) the agent switch note goes before the send's user row when the request ends with that row; otherwise it follows the newest row (one write records note and context block).`,
  `${DECISION_R7}: (store=false, Option B) the normalization lists of L1 and L3 include an OpenAI reasoning item's id on a request without server-side storage (store=false, including Codex OAuth's forced store=false), after a live check like D12's (tests/fixtures/openai/store-false-reasoning-id-cache.json: on gpt-6-luna with store=false, the next turn's request read all but 3 tokens of the turn's last request from the cache with the ids and without them, in each of 8 chats, and the API accepted both forms).`,
  `${DECISION_R7}: (L7, round 8, Option A) ${L7_RULE} The oracle generates a switched final wake (OpenAI after Anthropic turns); L1-L3 state the switched wake as outside their one-client domain.`,
  `${DECISION_R7}: (context cap, Option A) ${CONTEXT_CAP_RULE} That request is a stated exception to L1 and L3; a request that adds no block, or whose earlier blocks total 64 KB or less, drops nothing.`,
].join(" ");
const SCOPE =
  "The system prompt and tools sections, compaction and a new context (cold on purpose, promptCachePrefixMonitor.ts:183) and the `images` option at a step boundary are out of scope.";
const CLASS_LIMITS =
  "Decided limit D2 (limitOpenDeferredSearch, this file's model): a turn that ends while a deferred native web search is open (a provider error on the request after its step, or a Stop before its result) sent the open server_tool_use, which the rebuild drops, because any content after the tool results while it is open is a 400.";
/** Where a resume's new MCP Apps context block goes beside its [CONTINUE]: an allowed set. */
const Q10A = `${DECISION_R7} (Q10a, Option C): at a resume, a new MCP Apps context block may go before or after the request-only [CONTINUE] the resume adds (addInterruptedSentinel's sentinel, or AgentSession's row, which no request sent before); the oracle accepts either order (startOrders), and every later request, a retry of that resume included, owes the order the resume sent.`;
const EXCEPTIONS = `Exceptions, each one applied in this file's model to the owed side alone so a rebuild that keeps what it excepts still fails. A request with thinking off on a model that binds thinking to its prefix replays no thinking of history (thinkingTurnedOff, a predicate over the owed entries: messagePipeline.ts's anthropicThinkingReplay picks "strip" for it, #5086; ${DECISION_Q}, Q3 a), and the request that turns it back on replays that thinking again ("adaptive" keeps every block), so its rebuild repeats the last request that ran with thinking on, not the off one, then owes what each turn added since as L3 owes it (thinkingBackOnFrom; ${DECISION_R7}, Q3a extension, round 8). It is generated as a final wake that turns thinking off after Anthropic turns that thought, or as a last turn with thinking off that the final wake turns back on, on Claude Sonnet 5.5, which binds and offers off; where a reply thinks alone, the request with thinking off drops its row or message, so the rows around it meet as after an empty reply (each keeps its blocks, decision 5) and no [CONTINUE] follows a partial row of thinking alone, neither at a resume with thinking off nor where an earlier resume sent one (thinkingOffForm; ${DECISION_R7}, F8c: a reply of which the thinking-off request sends nothing counts as an empty reply in that request; class 5 covers the rows that meet; no \`[CONTINUE]\` follows (the row is gone)). AgentSession builds every request from a 413 "request too large" until a turn completes with dropToolMedia (toolMediaRetryInput), which sends each tool attachment of the history as an omission note (toolMediaDroppedAt: extractToolMediaAsUserMessagesFromModelMessages; ${DECISION_Q}, Q3 b): the images of a tool-media row become one note after its "[Attached N ...]" text, a block of its own that a user text after them does not join (decision 5), a tool result's images one note at its end, and the user's own images stay. Every later rebuild owes the same notes for the media of the turns before the newest such turn, and the media of that turn and later ones as they went out. A request that adds an MCP Apps context block while the blocks it would send before it total more than 64 KB, counted from the newest block that trimmed, sends none of them (trimsContext, contextTrimmedAt: placeRequestContext's run; ${DECISION_R7}, context cap, Option A: ${CONTEXT_CAP_RULE} That request is a stated exception to L1 and L3; a request that adds no block, or whose earlier blocks total 64 KB or less, drops nothing). Every later rebuild owes the blocks from that one on. It is generated with context texts of half the budget (AppContextSize): two blocks of exactly 64 KB in all, which a third block keeps, or one byte more, which a third block drops; and with texts one byte past the whole budget each, so the block after any one of them drops it.`;
const NOT_GENERATED = `Not generated: a web search result block without the fields the Anthropic provider's replay schema requires (decision D3; such a result is stored as a client tool part, isReplayableWebSearchResult; real reach 0 of 215). A result with a null title, which the API rejects with a 400 (decision D3, widened 2026-12-09), is generated beside a client call (untitledSearch) and judged as ${DECISION_R7} (F2 in-turn, round 7) states: the in-turn step fails as on main, and the rebuild sends the search's client form; thinking after it in its step is not generated (the #5887 receipt turnReplayOffAfterServerTool writes then leaves the thinking of the rows up to it out of every later request, which no law states). Not generated: a thinking-strip receipt written within a turn (L2's exception), a thinking level that changes other than off at the final wake or for the last turn and back on at the final wake (a change between two levels with thinking on, thinking off on an Anthropic model that does not bind thinking to its prefix), provider-side compaction. Not generated: a request through Codex OAuth, whose store=false providerModelFactory forces into the model's provider options (injectModelOpenAIStore), and whose requests go to the Codex endpoint; the chats without server-side storage get store=false the way Settings' Zero Data Retention option passes it (buildProviderOptions), so the request bodies they judge carry the same \`store: false\`, but no history drives the Codex OAuth route itself.`;
/** A view reopened with the newest block's text: it adds none. */
const Q10B = `${DECISION_R7} (Q10b, Option A): a context equal to the newest block already sent adds nothing, after a view closes and reopens too. So a view that closed and reopened with the text of the newest block the conversation sent adds no block.`;

// ---------------------------------------------------------------------------------------------
// States: the rebuild points and the bug classes, each entered by a constructed history.
// ---------------------------------------------------------------------------------------------

/** Whether a turn before turn `index` holds a reply row (holdsReplyRow). */
const repliedBefore = (plan: Plan, index: number): boolean =>
  plan.turns
    .slice(0, Math.max(index, 0))
    .some((turn) => holdsReplyRow(plan.wire, plan.thinking, turn));
const allSteps = (plan: Plan): PlanStep[] =>
  plan.turns.flatMap((turn) => [...turn.steps, ...(turn.partial ? [turn.partial] : [])]);
const calls = (plan: Plan, kind: string) =>
  plan.turns.some((turn) =>
    turn.steps.some((step) => step.calls.some((call) => call.kind === kind))
  );
const after = (plan: Plan, test: (previous: PlanTurn, turn: PlanTurn) => boolean) =>
  plan.turns.some((turn, index) => index > 0 && test(plan.turns[index - 1], turn));
const isPoll = (step: PlanStep) =>
  step.reasoning === "none" &&
  step.text == null &&
  step.textAfter == null &&
  step.calls.length === 1 &&
  step.calls[0].kind === "task_await";
/** A turn whose row holds nothing the request sends. */
const leftNothing = (plan: Plan, turn: PlanTurn) =>
  turn.steps.every(
    (step) => step.calls.length === 0 && stepEntries(plan.wire, step).length === 0
  ) &&
  (turn.partial == null || stepEntries(plan.wire, turn.partial).length === 0);

/**
 * An answer whose row filterEmptyAssistantMessages keeps and the wire drops: Anthropic thinking
 * without a signature and a blank text.
 */
const keptUntilTheWire = (plan: Plan, turn: PlanTurn) =>
  plan.wire === "anthropic" &&
  plan.thinking &&
  turn.end.kind === "answer" &&
  turn.steps.some((step) => step.reasoning !== "none") &&
  turn.steps.every((step) => step.calls.length === 0 && stepEntries(plan.wire, step).length === 0);

const rowBefore = (plan: Plan, kind: PlanRow["kind"]) =>
  plan.turns.some((turn) => turn.before.some((row) => row.kind === kind));

/** A turn without calls whose reply the rebuild drops (decision 5b): OpenAI reasoning only. */
const leftReasoningOnly = (plan: Plan, turn: PlanTurn) => {
  const steps = [...turn.steps, ...(turn.partial ? [turn.partial] : [])];
  const entries = steps.flatMap((step) => stepEntries(plan.wire, step));
  return (
    steps.every((step) => step.calls.length === 0) &&
    entries.length > 0 &&
    sendableReply(plan.wire, entries).length === 0
  );
};

const deepCalls = (plan: Plan): PlanDeepCall[] => plan.deepRow?.calls ?? [];
/** A deep-row part's payloads: its input, its output, its nested call's, its other key. */
const deepPayloads = (call: PlanDeepCall): Array<PlanPayload | null> => [
  call.input,
  call.output,
  call.nested?.input ?? null,
  call.nested?.output ?? null,
  call.extra,
];
const atBound = (payload: PlanPayload | null) => payload != null && !overBound(payload);
const direct = (kind: CorruptRow) => (plan: Plan) => plan.corrupt.includes(kind);
const tooLarge = (turn: PlanTurn) => turn.end.kind === "error" && turn.end.status === 413;
/** Whether a turn before turn `index` called a tool that returned media (a running call has none). */
const mediaBefore = (plan: Plan, index: number) =>
  plan.turns
    .slice(0, index)
    .some((turn) =>
      turn.steps.some((step) =>
        step.calls.some((call) => call.kind === "attach_file" || call.kind === "mcp_image")
      )
    );
/** A turn that resumes after a partial row, so its request ends with [CONTINUE] (continueOf). */
const resumedAfterPartialRow = (plan: Plan, turn: PlanTurn) =>
  resumesAfterPartialRow(plan, turn.index);
/** A turn whose Stop came while its last tool step's calls ran (ChatHistory.stopInTools). */
const stoppedInTools = (turn: PlanTurn) => (turn.partial?.calls.length ?? 0) > 0;
/** A resume or retry that adds an MCP Apps context block after rows that already went out. */
const changedAtResume = (plan: Plan, turn: PlanTurn) =>
  turn.user == null && contextBlockOf(plan, turn.index) != null;
/** A retry: the turn before it failed and left no row the resume continues. */
const isRetryOf = (plan: Plan, previous: PlanTurn) =>
  previous.end.kind === "error" && !leftPartialRow(plan, previous.index + 1);
/** The turns whose rebuild turns thinking back on and repeats the last one that sent it. */
const backOnFrom = (plan: Plan): number[] =>
  plan.turns.flatMap((_, index) => thinkingBackOnFrom(plan, index) ?? []);
const thoughtOut = (step: PlanStep) => step.reasoning === "signed" || step.reasoning === "redacted";
/** Whether a call of a turn before a later turn's has a tool that later turn's set leaves out. */
const toolLeft = (plan: Plan, test: (call: PlanStep["calls"][number]) => boolean) =>
  plan.toolsChange &&
  plan.turns.some((turn, index) =>
    [...turn.steps, ...(turn.partial == null ? [] : [turn.partial])].some((step) =>
      step.calls.some(
        (call) =>
          test(call) &&
          plan.turns.slice(index + 1).some((later) => !turnToolNames(later).has(call.name))
      )
    )
  );
/** Whether `step`'s search is the deferred one its turn left open (openDeferredSearch). */
const leftOpen = (turn: PlanTurn, step: PlanStep) =>
  step.search != null && openDeferredSearch(turn) === STREAMED.searchId(step.key);
/** A switched wake after a step (a stopped one included) that `test` selects. */
const switchedAfter = (plan: Plan, test: (step: PlanStep, turn: PlanTurn) => boolean) =>
  plan.switched != null &&
  plan.turns.some((turn) =>
    [...turn.steps, ...(turn.partial ? [turn.partial] : [])].some((step) => test(step, turn))
  );

const STATES = {
  "a message after an answer": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        previous.end.kind === "answer" && turn.start === "message" && turn.steps.length > 0
    ),
  "a resume after an answer": (plan: Plan) =>
    after(plan, (previous, turn) => previous.end.kind === "answer" && turn.start === "resume"),
  "a resume after Stop": (plan: Plan) =>
    after(plan, (previous, turn) => previous.end.kind === "stop" && turn.start === "resume"),
  // The row stays empty and not partial: AgentSession persists a [CONTINUE] row after it.
  "a resume after a Stop that committed nothing": (plan: Plan) =>
    after(plan, (previous, turn) => stoppedEmpty(previous) && turn.start === "resume"),
  "a message after Stop": (plan: Plan) =>
    after(plan, (previous, turn) => previous.end.kind === "stop" && turn.start === "message"),
  "a resume after a Stop while calls ran": (plan: Plan) =>
    after(plan, (previous, turn) => stoppedInTools(previous) && turn.start === "resume"),
  "a message after a Stop while calls ran": (plan: Plan) =>
    after(plan, (previous, turn) => stoppedInTools(previous) && turn.start === "message"),
  // The row holds the running calls alone: they are what makes it worth committing.
  "a Stop while the calls of a row's only step ran": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        stoppedInTools(turn) &&
        turn.steps.length === 0 &&
        turn.partial?.text == null &&
        turn.partial?.textAfter == null &&
        turn.partial?.reasoning === "none"
    ),
  // A call before the one the Stop came during returned: its result went out in no request.
  "a Stop after a call of its step returned": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        stoppedInTools(turn) &&
        turn.partial?.calls.some(
          (call) => REJECTED_INPUT_KINDS[call.kind] == null && !turn.unanswered.includes(call.id)
        ) === true
    ),
  "a Stop while calls ran beside a rejected input": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        stoppedInTools(turn) &&
        turn.partial?.calls.some((call) => REJECTED_INPUT_KINDS[call.kind] != null) === true
    ),
  "a Stop after a call that returned media": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        stoppedInTools(turn) &&
        turn.partial?.calls.some(
          (call) => call.kind === "attach_file" && !turn.unanswered.includes(call.id)
        ) === true
    ),
  "a Stop while an MCP call ran": (plan: Plan) =>
    plan.turns.some(
      (turn) => turn.partial?.calls.some((call) => call.kind.startsWith("mcp_")) === true
    ),
  // Its search replays as the blocks it streamed, so the thinking after it stays.
  "a Stop while calls ran after a native web search": (plan: Plan) =>
    plan.turns.some((turn) => stoppedInTools(turn) && turn.partial?.search === "results"),
  // D2 and Q3 together: the search never gets its result, and its step's client calls get the
  // interrupted result.
  "a Stop while the calls beside a deferred native web search ran": (plan: Plan) =>
    plan.turns.some((turn) => stoppedInTools(turn) && turn.partial?.search === "deferred"),
  "a Stop while calls ran after thinking": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        stoppedInTools(turn) &&
        (turn.partial?.reasoning === "signed" || turn.partial?.reasoning === "redacted")
    ),
  "a Stop during thinking": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        turn.partial?.reasoning === "signed" &&
        turn.partial.text == null &&
        turn.partial.calls.length === 0
    ),
  "a retry after a 500 or 529": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        previous.end.kind === "error" && previous.end.status !== 400 && turn.start === "resume"
    ),
  "a retry after a 400": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        previous.end.kind === "error" && previous.end.status === 400 && turn.start === "resume"
    ),
  // The request ends after the partial row an earlier resume recorded: its record writes nothing.
  "a retry of a resume that sent [CONTINUE] and failed before any output": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        resumedAfterPartialRow(plan, previous) &&
        previous.end.kind === "error" &&
        previous.steps.length === 0 &&
        turn.start === "resume"
    ),
  "the recorded Anthropic response": (plan: Plan) => allSteps(plan).some((step) => step.recorded),
  "a native web search": (plan: Plan) => allSteps(plan).some((step) => step.search === "results"),
  "a native web search that fails": (plan: Plan) =>
    allSteps(plan).some((step) => step.search === "error"),
  "a deferred native web search": (plan: Plan) =>
    allSteps(plan).some((step) => step.search === "deferred"),
  // D3 widened and F2 in-turn: the request after its step fails to build, and the rebuild sends
  // the search's client form.
  "an untitled web search result beside a client call": (plan: Plan) =>
    plan.turns.some((turn) => turn.end.kind === "rejected"),
  "a retry after an untitled web search result": (plan: Plan) =>
    after(plan, (previous, turn) => previous.end.kind === "rejected" && turn.start === "resume"),
  "a message after an untitled web search result": (plan: Plan) =>
    after(plan, (previous, turn) => previous.end.kind === "rejected" && turn.start === "message"),
  // The Stop comes before the request that would fail: the rebuild sends the client form.
  "a Stop while calls ran after an untitled web search result": (plan: Plan) =>
    plan.turns.some((turn) => stoppedInTools(turn) && turn.partial?.search === "untitled"),
  "a turn that ends while a deferred native web search is open": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        turn.end.kind !== "answer" &&
        turn.steps.at(-1)?.search === "deferred" &&
        turn.partial?.opensWith == null
    ),
  // L7: each kind of search, as the first request to another client owes it.
  "a switch to another client after a native web search": (plan: Plan) =>
    switchedAfter(plan, (step) => step.search === "results"),
  "a switch to another client after a native web search that fails": (plan: Plan) =>
    switchedAfter(plan, (step) => step.search === "error"),
  "a switch to another client after a deferred native web search's result": (plan: Plan) =>
    switchedAfter(plan, (step, turn) => step.search === "deferred" && !leftOpen(turn, step)),
  "a switch to another client after a deferred native web search left open": (plan: Plan) =>
    switchedAfter(plan, (step, turn) => leftOpen(turn, step)),
  "a switch to another client after a Stop while the calls beside a deferred search ran": (
    plan: Plan
  ) => switchedAfter(plan, (step, turn) => step === turn.partial && leftOpen(turn, step)),
  "a switch to another client after an untitled web search result": (plan: Plan) =>
    switchedAfter(plan, (step) => step.search === "untitled"),
  // Claude through OpenRouter: the wire is Anthropic's, the options namespace is not.
  "a switch to Claude through OpenRouter after a native web search": (plan: Plan) =>
    plan.switchedTo === "openrouter" && switchedAfter(plan, (step) => step.search != null),
  "a switch to Claude through OpenRouter after a deferred native web search left open": (
    plan: Plan
  ) =>
    plan.switchedTo === "openrouter" && switchedAfter(plan, (step, turn) => leftOpen(turn, step)),
  "a tool that throws": (plan: Plan) => calls(plan, "fails") || calls(plan, "string_fails"),
  "an ordinary call of a tool that threw": (plan: Plan) => {
    const all = plan.turns.flatMap((turn) => turn.steps.flatMap((step) => step.calls));
    const thrown = new Set(
      all.filter((call) => THROWN_KINDS[call.kind] != null).map((c) => c.name)
    );
    return all.some((call) => THROWN_KINDS[call.kind] == null && thrown.has(call.name));
  },
  "a run of no-progress task_await polls": (plan: Plan) =>
    plan.turns.some((turn) =>
      turn.steps.some(
        (step, index) =>
          isPoll(step) && turn.steps[index + 1] != null && isPoll(turn.steps[index + 1])
      )
    ),
  "a tool that returns undefined": (plan: Plan) => calls(plan, "returns_undefined"),
  "a tool with model-only notes": (plan: Plan) => calls(plan, "notes_tool"),
  "a thrown error text with a NUL": (plan: Plan) => calls(plan, "string_fails"),
  "an empty reply then a user row": (plan: Plan) =>
    after(plan, (previous, turn) => leftNothing(plan, previous) && turn.user != null),
  "an OpenAI reasoning-only reply then a user row": (plan: Plan) =>
    after(plan, (previous, turn) => leftReasoningOnly(plan, previous) && turn.user != null),
  "an MCP result without server identity": (plan: Plan) => calls(plan, "mcp_noid"),
  "deep JSON tool output": (plan: Plan) => calls(plan, "deep_json"),
  "an MCP part with a NUL": (plan: Plan) => calls(plan, "mcp_link"),
  "whitespace-only text in a step with calls": (plan: Plan) =>
    plan.turns.some((turn) =>
      turn.steps.some(
        (step) => step.calls.length > 0 && step.text != null && step.text.trim() === ""
      )
    ),
  "a user row of whitespace and an image": (plan: Plan) =>
    plan.turns.some((turn) => turn.user?.image === true && turn.user.text?.trim() === ""),
  "MCP Apps context": (plan: Plan) => plan.turns.some((turn) => turn.appContext != null),
  "a changed MCP Apps context": (plan: Plan) =>
    plan.turns.filter((turn) => turn.user != null && contextBlockOf(plan, turn.index) != null)
      .length > 1,
  // A late row before that user row: the block meets the late row too.
  "MCP Apps context before a user row of an image alone after a late row": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        previous.late.length > 0 &&
        turn.user != null &&
        turn.user.text == null &&
        contextBlockOf(plan, turn.index) != null
    ),
  // A resume after Stop sends the context the stopped turn's rows went out with.
  "MCP Apps context at a resume after Stop": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        previous.end.kind === "stop" && turn.start === "resume" && turn.appContext != null
    ),
  "a changed MCP Apps context at a retry": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        changedAtResume(plan, turn) &&
        isRetryOf(plan, previous) &&
        newestSentContext(plan, turn.index) != null
    ),
  "an MCP Apps context that first appears at a retry": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        changedAtResume(plan, turn) &&
        isRetryOf(plan, previous) &&
        newestSentContext(plan, turn.index) == null
    ),
  "a changed MCP Apps context at a retry of a resume": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        changedAtResume(plan, turn) && isRetryOf(plan, previous) && previous.start === "resume"
    ),
  "a changed MCP Apps context at a resume": (plan: Plan) =>
    plan.turns.some((turn) => changedAtResume(plan, turn) && leftPartialRow(plan, turn.index)),
  "an MCP Apps context at a resume after an answer": (plan: Plan) =>
    after(plan, (previous, turn) => changedAtResume(plan, turn) && previous.end.kind === "answer"),
  // The resume's [CONTINUE] and its new block go out in either order (startOrders, Q10a).
  "a resume that adds an MCP Apps context beside its [CONTINUE]": (plan: Plan) =>
    plan.turns.some((turn) => startOrders(plan, turn.index).length > 1),
  // The retry repeats the order that resume sent (L1).
  "a retry of a resume that added an MCP Apps context beside its [CONTINUE]": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        turn.user == null &&
        isRetryOf(plan, previous) &&
        startOrders(plan, previous.index).length > 1
    ),
  // The block goes before the image, as before a row's text.
  "an MCP Apps context block on a user row of an image alone": (plan: Plan) =>
    plan.turns.some((turn) => turn.user?.text === null && contextBlockOf(plan, turn.index) != null),
  "a closed MCP Apps view": (plan: Plan) =>
    after(plan, (previous, turn) => previous.appContext != null && turn.appContext == null),
  "an MCP Apps context that repeats a block already sent": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        turn.appContext != null &&
        turn.appContext !== previous.appContext &&
        contextBlockOf(plan, turn.index) == null
    ),
  // The context cap (trimsContext): the blocks before a new one total more than the budget.
  "an MCP Apps context past the budget": (plan: Plan) =>
    plan.turns.some((turn) => trimsContext(plan, turn.index)),
  // Exactly the budget is not past it: the new block keeps every block before it.
  "an MCP Apps context at the budget": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        contextBlockOf(plan, turn.index) != null &&
        contextRunBytes(plan, turn.index) === CONTEXT_BUDGET_BYTES
    ),
  // The new block goes after the rows that went out, and the ones before it leave.
  "an MCP Apps context past the budget at a resume": (plan: Plan) =>
    plan.turns.some((turn) => turn.user == null && trimsContext(plan, turn.index)),
  // One block alone past the budget: the next block sends none before it.
  "an MCP Apps context past the budget after one block": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        trimsContext(plan, turn.index) &&
        contextRunBytes(plan, turn.index) === utf8Bytes(newestSentContext(plan, turn.index) ?? "")
    ),
  // A block a resume sent after a row (MuxMetadata.mcpAppContext's `after`) leaves too.
  "an MCP Apps context past the budget after a block a resume added": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        trimsContext(plan, turn.index) &&
        plan.turns
          .slice(0, turn.index)
          .some((earlier) => earlier.user == null && contextBlockOf(plan, earlier.index) != null)
    ),
  // A note and a block at one user row: the block that rides on it, the note, then the row (F5).
  "an agent switch at a message that adds an MCP Apps context": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        turn.user != null &&
        contextBlockOf(plan, turn.index) != null &&
        turn.agent !== previous.agent &&
        repliedBefore(plan, turn.index)
    ),
  // A note and a block at one row: the turn's start (its block), then its note.
  "an agent switch at a resume that adds an MCP Apps context": (plan: Plan) =>
    after(
      plan,
      (previous, turn) =>
        changedAtResume(plan, turn) &&
        turn.agent !== previous.agent &&
        repliedBefore(plan, turn.index)
    ),
  // The retried row already went out with the resume's block: the note goes after it.
  "an agent switch at a retry after a resume added an MCP Apps context": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 1 &&
        isRetryOf(plan, plan.turns[index - 1]) &&
        changedAtResume(plan, plan.turns[index - 1]) &&
        turn.agent !== plan.turns[index - 1].agent &&
        repliedBefore(plan, index)
    ),
  // The retried row already went out with the resume's note: the block goes after it.
  "an MCP Apps context at a retry after a resume switched agents": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 1 &&
        changedAtResume(plan, turn) &&
        isRetryOf(plan, plan.turns[index - 1]) &&
        plan.turns[index - 1].user == null &&
        plan.turns[index - 1].agent !== plan.turns[index - 2].agent &&
        repliedBefore(plan, index - 1)
    ),
  "an agent-message label in the model's text": (plan: Plan) =>
    allSteps(plan).some((step) => step.text?.includes(QUOTED_AGENT_LABEL) === true),
  "Token Budget item-ID tags": (plan: Plan) => plan.tagIds,
  "a turn an older build wrote": (plan: Plan) => plan.legacy != null,
  "a result shaped like an image tool's": (plan: Plan) => calls(plan, "image_like"),
  "an older build's thinking signature": (plan: Plan) =>
    plan.legacy?.steps[0].reasoning === "signed",
  "redacted thinking before a rebuild": (plan: Plan) =>
    plan.turns
      .slice(0, -1)
      .some((turn) => turn.steps.some((step) => step.reasoning === "redacted")),
  "unsigned thinking in a step with calls": (plan: Plan) =>
    plan.turns.some((turn) =>
      turn.steps.some((step) => step.reasoning === "unsigned" && step.calls.length > 0)
    ),
  "an older build's thinking before a native web search": (plan: Plan) =>
    plan.legacy?.steps[0].reasoning === "signed" &&
    allSteps(plan).some((step) => step.search != null),
  // addInterruptedSentinel sees the resume's row, so the [CONTINUE] row stays.
  "a resume answered with thinking the wire drops, then a user row": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 1 &&
        turn.user != null &&
        plan.turns[index - 1].start === "resume" &&
        keptUntilTheWire(plan, plan.turns[index - 1]) &&
        plan.turns[index - 2].end.kind === "stop"
    ),
  // filterEmptyAssistantMessages drops the newest row (OpenAI reasoning alone), so the request
  // ends with the sentinel after an older partial row (D1).
  "a resume after a row the rebuild drops, after a partial row": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 1 &&
        turn.start === "resume" &&
        plan.turns[index - 1].end.kind === "stop" &&
        leftReasoningOnly(plan, plan.turns[index - 1]) &&
        plan.turns[index - 2].end.kind === "stop" &&
        plan.turns[index - 2].steps.length > 0
    ),
  "a tagged user row of an image alone": (plan: Plan) =>
    plan.tagIds && plan.turns.some((turn) => turn.user != null && turn.user.text == null),
  "a budget warning before a user row": (plan: Plan) => rowBefore(plan, "warning"),
  "a synthetic row before a user row": (plan: Plan) => rowBefore(plan, "synthetic"),
  "a display-only row before a user row": (plan: Plan) => rowBefore(plan, "hidden"),
  "a budget-rejected row before a user row": (plan: Plan) => rowBefore(plan, "rejected"),
  "two rows written between a request and its reply": (plan: Plan) =>
    plan.turns.some((turn) => turn.late.length > 1),
  // The row the switch request ended with records its note (MuxMetadata.agentTransition).
  "a turn after an agent switch": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 1 &&
        plan.turns[index - 1].agent !== plan.turns[index - 2].agent &&
        turn.agent === plan.turns[index - 1].agent
    ),
  // A switch turn whose row is gone: the row its request ended with records the note instead.
  "a switch turn that leaves no reply row": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        repliedBefore(plan, index) &&
        turn.agent !== plan.turns[index - 1].agent &&
        !holdsReplyRow(plan.wire, plan.thinking, turn)
    ),
  // The conversation left the agent where the turn without a reply ran it.
  "an agent switch right after a turn that left no reply row": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        repliedBefore(plan, index - 1) &&
        !holdsReplyRow(plan.wire, plan.thinking, plan.turns[index - 1]) &&
        turn.agent !== plan.turns[index - 1].agent
    ),
  // Nothing the model wrote came from another agent, so there is no switch to note.
  "an agent change before any reply": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 0 && !repliedBefore(plan, index) && turn.agent !== plan.turns[index - 1].agent
    ),
  // The note carries the plan file as the switch read it; a later plan turn rewrites the file.
  "a plan handoff, then a new plan": (plan: Plan) =>
    plan.turns.some(
      (turn, index) =>
        index > 0 &&
        plan.turns[index - 1].agent === "plan" &&
        turn.agent === "exec" &&
        plan.turns.slice(index + 1).some((later) => later.agent === "plan")
    ),
  "OpenAI item references": (plan: Plan) =>
    plan.wire === "openai" &&
    plan.turns.some((turn) =>
      turn.steps.some(
        (step) => step.calls.length > 0 && (step.reasoning !== "none" || step.text != null)
      )
    ),
  "an older build's image_generate result, which has no source": (plan: Plan) =>
    plan.legacy?.steps[0].calls[0].name === "image_generate",
  "an older build's texts in more than one part": (plan: Plan) => plan.legacy?.textDeltas === true,
  "a Stop that cut an OpenAI reasoning item before its encrypted content": (plan: Plan) =>
    plan.wire === "openai" && plan.turns.some((turn) => turn.partial?.reasoning === "unsigned"),
  "an older build's row with a payload over the bound": (plan: Plan) =>
    deepCalls(plan).some((call) => deepPayloads(call).some(overBound)),
  "an output over the bound": (plan: Plan) => deepCalls(plan).some((c) => overBound(c.output)),
  "an input over the bound": (plan: Plan) => deepCalls(plan).some((c) => overBound(c.input)),
  "an output at the bound": (plan: Plan) => deepCalls(plan).some((c) => atBound(c.output)),
  "an input at the bound": (plan: Plan) => deepCalls(plan).some((c) => atBound(c.input)),
  "a chain of arrays over the bound": (plan: Plan) =>
    deepCalls(plan).some((call) =>
      deepPayloads(call).some((p) => overBound(p) && p?.container === "array")
    ),
  "the depth reached in a later child": (plan: Plan) =>
    deepCalls(plan).some((call) =>
      deepPayloads(call).some((p) => overBound(p) && p?.branch === "later")
    ),
  "a nested call's input over the bound": (plan: Plan) =>
    deepCalls(plan).some((c) => overBound(c.nested?.input ?? null)),
  "a nested call's output over the bound": (plan: Plan) =>
    deepCalls(plan).some((c) => overBound(c.nested?.output ?? null)),
  "a tool part over the bound beside shallow ones": (plan: Plan) => {
    const calls = deepCalls(plan);
    const deep = calls.filter((call) => deepPayloads(call).some(overBound)).length;
    return deep > 0 && deep < calls.length;
  },
  "an older build's tool input that is an array": (plan: Plan) =>
    deepCalls(plan).some((call) => call.nonObject === "array"),
  "an older build's tool input that is null": (plan: Plan) =>
    deepCalls(plan).some((call) => call.nonObject === "null"),
  "a deep key other than input and output": (plan: Plan) =>
    deepCalls(plan).some((call) => call.extra != null),
  "a streamed tool input over the bound": (plan: Plan) => calls(plan, "deep_input"),
  "a streamed tool input that is an array": (plan: Plan) => calls(plan, "array_input"),
  "a streamed tool input that is null": (plan: Plan) => calls(plan, "null_input"),
  "a streamed tool input that is a string": (plan: Plan) => calls(plan, "string_input"),
  // F2 in-turn: no request of its turn carries the call; the next turn's rebuild sends it first.
  "a streamed tool input over the bound beside an untitled web search result": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        turn.end.kind === "rejected" &&
        turn.steps.at(-1)?.calls.some((call) => call.kind === "deep_input") === true
    ),
  "a retry after a 413": (plan: Plan) =>
    after(plan, (previous, turn) => tooLarge(previous) && turn.start === "resume"),
  "a message after a 413": (plan: Plan) =>
    after(plan, (previous, turn) => tooLarge(previous) && turn.start === "message"),
  "older tool media at a request after a 413": (plan: Plan) =>
    plan.turns.some((turn) => turn.dropToolMedia && mediaBefore(plan, turn.index)),
  // The drop ends with this turn's rebuild, which still sends the older media as notes.
  "older tool media after the turn that completed after a 413": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        turn.index > 0 &&
        plan.turns[turn.index - 1].dropToolMedia &&
        !turn.dropToolMedia &&
        mediaBefore(plan, turn.index - 1)
    ),
  // The drop's record is on the row of the reply that ended it, a row the request leaves out:
  // the rebuild reads it from the rows before the empty-reply filter.
  "older tool media after a 413's drop ended with an empty reply": (plan: Plan) =>
    plan.turns.some(
      (turn) =>
        turn.index > 0 &&
        plan.turns[turn.index - 1].dropToolMedia &&
        !turn.dropToolMedia &&
        leftNothing(plan, plan.turns[turn.index - 1]) &&
        mediaBefore(plan, turn.index - 1)
    ),
  "thinking turned off after a reply of thinking alone": (plan: Plan) =>
    turnsThinkingOff(plan) && allSteps(plan).some(thinksAlone),
  // The resume's note is recorded on the partial row, which a request with thinking off drops.
  "thinking turned off after a switch note that followed a partial row of thinking alone": (
    plan: Plan
  ) =>
    turnsThinkingOff(plan) &&
    after(
      plan,
      (previous, turn) =>
        turn.start === "resume" &&
        previous.agent !== turn.agent &&
        previous.partial != null &&
        thinksAlone(previous.partial)
    ),
  // The search writes no thinking-replay receipt (decision 1), so the requests with thinking on
  // after it send the reply of thinking alone as sent, and thinking off drops it as without one.
  "thinking turned off after a reply of thinking alone, then a native web search": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    plan.turns.some(
      (turn, index) =>
        [...turn.steps, ...(turn.partial == null ? [] : [turn.partial])].some(thinksAlone) &&
        plan.turns.slice(index + 1).some((later) => later.steps.some((step) => step.search))
    ),
  // The row keeps the calls of its earlier steps, so the [CONTINUE] after it stays.
  "thinking turned off after a Stop in a later step of thinking alone": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    after(
      plan,
      (previous, turn) =>
        turn.start === "resume" &&
        previous.steps.length > 0 &&
        previous.partial != null &&
        thinksAlone(previous.partial)
    ),
  // The tool-media row after the results is the row of the calls too: the thinking after it
  // starts no row of its own, so the [CONTINUE] stays.
  "thinking turned off after a Stop in thinking alone after a tool-media row": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    after(
      plan,
      (previous, turn) =>
        turn.start === "resume" &&
        previous.partial != null &&
        thinksAlone(previous.partial) &&
        previous.steps.at(-1)?.calls.some((call) => call.kind === "attach_file") === true
    ),
  // AgentSession's [CONTINUE] row after a complete reply is a history row, not the sentinel after
  // a partial one: it stays when the request drops the reply of thinking alone before it.
  "thinking turned off after a resume of a reply of thinking alone": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    after(plan, (previous, turn) => {
      const reply = previous.steps.at(-1);
      return (
        turn.start === "resume" &&
        previous.end.kind === "answer" &&
        reply != null &&
        thinksAlone(reply)
      );
    }),
  // The resume's new block is recorded on the partial row, which a request with thinking off
  // drops: the block still goes out.
  "thinking turned off after a resume added an MCP Apps context after a partial row of thinking alone":
    (plan: Plan) =>
      turnsThinkingOff(plan) &&
      after(
        plan,
        (previous, turn) =>
          changedAtResume(plan, turn) &&
          previous.steps.length === 0 &&
          previous.partial != null &&
          thinksAlone(previous.partial)
      ),
  "thinking turned off after thinking went out": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    allSteps(plan).some((step) => step.reasoning === "signed" || step.reasoning === "redacted"),
  // The notes a request sent are blocks of their tool-media row: no join takes them.
  "thinking turned off after a 413's omission notes went out": (plan: Plan) =>
    turnsThinkingOff(plan) &&
    plan.turns.some((turn) => turn.thinking && turn.dropToolMedia && mediaBefore(plan, turn.index)),
  // The rebuild repeats the last request with thinking on, not the off turn's (thinkingBackOnFrom).
  "thinking turned back on after thinking went out": (plan: Plan) =>
    backOnFrom(plan).some((from) => from >= 0) && allSteps(plan).some(thoughtOut),
  // The off turn's requests met the user rows around the reply; the rebuild sends them apart again.
  "thinking turned back on after a reply of thinking alone": (plan: Plan) =>
    backOnFrom(plan).length > 0 && allSteps(plan).some(thinksAlone),
  // What the off turn added is owed as its requests sent its results.
  "thinking turned back on after a turn with thinking off ran tools": (plan: Plan) =>
    plan.turns.some(
      (_, index) =>
        thinkingBackOnFrom(plan, index) != null &&
        plan.turns[index - 1].steps.some((s) => s.calls.length > 0)
    ),
  // No turn before the off one ran with thinking on: only the older build's turn thought.
  "thinking turned back on after an older build's thinking alone": (plan: Plan) =>
    plan.legacy != null && backOnFrom(plan).includes(-1),
  "thinking turned off on OpenAI after reasoning went out": (plan: Plan) =>
    plan.wire === "openai" && turnsThinkingOff(plan) && allSteps(plan).some(thoughtOut),
  // An OpenAI rebuild keeps every reasoning item, so it repeats the off turn's last request.
  "thinking turned back on on OpenAI": (plan: Plan) =>
    plan.wire === "openai" &&
    plan.thinking &&
    after(plan, (previous, turn) => !previous.thinking && turn.thinking),
  // The next request of the turn sends the step's reasoning item inline with its id (sentForm).
  "a reasoning step on OpenAI without server-side storage": (plan: Plan) =>
    plan.wire === "openai" &&
    !plan.store &&
    plan.turns.some((turn) => turn.steps.some((s) => s.calls.length > 0 && thoughtOut(s))),
  // No request carried the stopped step's reasoning item: the rebuild sends it first.
  "a Stop after reasoning on OpenAI without server-side storage": (plan: Plan) =>
    plan.wire === "openai" &&
    !plan.store &&
    plan.turns.some((turn) => turn.partial?.reasoning === "signed"),
  "a call whose tool left the tool set": (plan: Plan) =>
    toolLeft(plan, (call) => !NOTE_TOOLS.includes(call.name)),
  // mcpModelOutput's replay tools come from the history's snapshots, not the turn's tool set.
  "an MCP call whose tool left the tool set": (plan: Plan) =>
    toolLeft(plan, (call) => call.kind.startsWith("mcp_")),
  "a native web search whose tool left the tool set": (plan: Plan) =>
    plan.toolsChange &&
    plan.turns.some(
      (turn, index) =>
        turn.steps.some((step) => step.search) &&
        plan.turns.slice(index + 1).some((later) => !turnToolNames(later).has("web_search"))
    ),
  // The direct build (L5) over each row no current writer writes.
  "direct: a user row without metadata": direct("a user row without metadata"),
  "direct: an assistant row without metadata": direct("an assistant row without metadata"),
  "direct: a missing MCP result": direct("a missing MCP result"),
  "direct: an MCP result it cannot read": direct("an MCP result it cannot read"),
  "direct: tool inputs that are no object": direct("tool inputs that are no object"),
  "direct: an image tool result of other shapes": direct("an image tool result of other shapes"),
  "direct: reasoning replay data of other types": direct("reasoning replay data of other types"),
  "direct: step boundaries out of order": direct("step boundaries out of order"),
  "direct: a tool part with its output redacted": direct("a tool part with its output redacted"),
  "direct: an MCP Apps context record of other shapes": direct(
    "an MCP Apps context record of other shapes"
  ),
  // No history row reaches the request: placeRequestContext sends the live block alone.
  "direct: rows that all leave the request, with a live MCP Apps context": (plan: Plan) =>
    plan.allRowsLeave && plan.turns[0].appContext != null,
  // No row and no context: the request would send nothing, so the build refuses it (Q18).
  "direct: rows that all leave the request, with no MCP Apps context": (plan: Plan) =>
    plan.allRowsLeave && plan.turns[0].appContext == null,
  // placeRequestContext reads the newest block each row recorded: this row's record keeps none.
  "direct: an MCP Apps context record of other shapes, with a live context": (plan: Plan) =>
    plan.corrupt.includes("an MCP Apps context record of other shapes") &&
    plan.turns[0].appContext != null,
  // filterEmptyAssistantMessages drops it with no kept row before it to carry its notes to.
  "direct: an assistant row with nothing to send before every other row": (plan: Plan) =>
    plan.corrupt[0] === "an assistant row with nothing to send",
} satisfies Record<string, (plan: Plan) => boolean>;
type State = keyof typeof STATES;
const ALL_STATES = Object.keys(STATES) as State[];
/** The states a chat's plan reaches, read from the plan alone (the oracle's `reached`). */
const reached = (plan: Plan): State[] => ALL_STATES.filter((state) => STATES[state](plan));

// ---------------------------------------------------------------------------------------------
// Constructed histories: each state, built on a generated history and inside its bounds.
// ---------------------------------------------------------------------------------------------

const step = (shape: Partial<StepHistory> = {}): StepHistory => ({
  reasoning: "none",
  text: "plain",
  calls: ["bash"],
  textAfter: false,
  caller: false,
  ...shape,
});
const turn = (shape: Partial<TurnHistory> = {}): TurnHistory => ({
  agent: "exec",
  image: "none",
  before: [],
  late: 0,
  blankText: false,
  steps: [step()],
  final: { reasoning: "none", answer: "text" },
  end: "answer",
  next: "message",
  view: "same",
  ...shape,
});
/** A chat on the generated history's wire and thinking, unless `shape` says otherwise. */
const chat = (generated: ChatHistory, shape: Partial<ChatHistory>): ChatHistory => ({
  wire: generated.wire,
  thinking: generated.thinking,
  tagIds: false,
  legacy: false,
  appContext: false,
  turns: [turn()],
  legacyTool: "image_edit",
  legacyTextDeltas: false,
  deepRow: null,
  corrupt: [],
  finalThinkingOff: false,
  tooLarge: false,
  stopInTools: false,
  callsBeforeStop: 0,
  thinkingBackOn: false,
  store: true,
  toolsChange: false,
  untitledSearch: false,
  switchClient: false,
  allRowsLeave: false,
  switchTo: "openai",
  appContextSize: "small",
  ...shape,
});
/** A deep-row payload one container past the bound, of objects, along the first child. */
const deep = (shape: Partial<DeepPayloadHistory> = {}): DeepPayloadHistory => ({
  over: true,
  container: "object",
  branch: "first",
  ...shape,
});
/** A deep-row tool part whose payloads are shallow unless `shape` says otherwise. */
const deepCall = (shape: Partial<DeepCallHistory> = {}): DeepCallHistory => ({
  input: null,
  output: null,
  nested: null,
  extra: null,
  nonObject: null,
  ...shape,
});
/** Media from turn 0's tools, then a tool step whose next request gets a 413, then the retry. */
const mediaThen413 = (generated: ChatHistory, wire: ChatHistory["wire"]) =>
  chat(generated, {
    wire,
    tooLarge: true,
    turns: [
      turn({ steps: [step({ calls: ["attach_file", "mcp_image", "bash"] })] }),
      turn({ steps: [step({ calls: ["attach_file"] })], end: "error400", next: "resume" }),
    ],
  });
/**
 * D2: a turn that ends before its deferred search's result arrives. Its attachment rode inside
 * the tool result while the search was open, and the rebuild keeps it there.
 */
const deferredThenEnd = (generated: ChatHistory, end: TurnHistory["end"]) =>
  chat(generated, {
    wire: "anthropic",
    thinking: true,
    turns: [
      turn({
        steps: [step({ reasoning: "signed", calls: ["web_search_deferred", "attach_file"] })],
        final: { reasoning: "none", answer: "none" },
        end,
      }),
    ],
  });
const oneCall = (
  generated: ChatHistory,
  kind: StepHistory["calls"][number],
  wire = generated.wire
) => chat(generated, { wire, turns: [turn({ steps: [step({ calls: [kind, "bash"] })] })] });

interface Construction {
  name: string;
  enters: readonly State[];
  build: (generated: ChatHistory) => ChatHistory;
}
const CONSTRUCTED: readonly Construction[] = [
  {
    name: "two answered turns",
    enters: ["a message after an answer"],
    build: (generated) => chat(generated, { turns: [turn(), turn()] }),
  },
  {
    name: "a Stop after a step, then resume",
    enters: ["a resume after Stop"],
    build: (generated) => chat(generated, { turns: [turn({ end: "stop", next: "resume" })] }),
  },
  {
    // AgentSession's [CONTINUE] row is a user row: the request ends with no partial row (R).
    name: "an answer, then resume",
    enters: ["a resume after an answer"],
    build: (generated) => chat(generated, { turns: [turn({ next: "resume" })] }),
  },
  {
    name: "a Stop after a step, then a message",
    enters: ["a message after Stop"],
    build: (generated) => chat(generated, { turns: [turn({ end: "stop", next: "message" })] }),
  },
  {
    name: "a Stop during thinking",
    enters: ["a Stop during thinking"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({ final: { reasoning: "signed", answer: "none" }, end: "stop", next: "resume" }),
        ],
      }),
  },
  {
    // filterEmptyAssistantMessages drops the OpenAI row of reasoning alone, so no [CONTINUE].
    name: "an OpenAI Stop during thinking, then resume",
    enters: ["a Stop during thinking", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "none" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a 500 after a step, then retry",
    enters: ["a retry after a 500 or 529"],
    build: (generated) => chat(generated, { turns: [turn({ end: "error500", next: "resume" })] }),
  },
  {
    name: "a 529 after a step, then retry",
    enters: ["a retry after a 500 or 529"],
    build: (generated) => chat(generated, { turns: [turn({ end: "error529", next: "resume" })] }),
  },
  {
    name: "a 400 after a step, then retry",
    enters: ["a retry after a 400"],
    build: (generated) => chat(generated, { turns: [turn({ end: "error400", next: "resume" })] }),
  },
  {
    // The resume records turn 0's row; its 500s leave no row, so the retry ends after it again.
    name: "a Stop after a step, a resume that fails before any output, then its retry",
    enters: [
      "a resume after Stop",
      "a retry after a 500 or 529",
      "a retry of a resume that sent [CONTINUE] and failed before any output",
    ],
    build: (generated) =>
      chat(generated, {
        turns: [
          turn({ end: "stop", next: "resume" }),
          turn({ steps: [], end: "error500", next: "resume" }),
        ],
      }),
  },
  {
    name: "the recorded Anthropic response",
    enters: ["the recorded Anthropic response", "a message after an answer"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        turns: [turn({ final: { reasoning: "none", answer: "recorded" } }), turn()],
      }),
  },
  {
    name: "a native web search",
    enters: ["a native web search"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    // The recorded exchange's shape: the search is the step's first block.
    name: "a native web search that opens its step",
    enters: ["a native web search"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [step({ text: null, calls: ["web_search", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "a deferred native web search",
    enters: ["a deferred native web search"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search_deferred", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "a deferred native web search, then a 500",
    enters: ["a turn that ends while a deferred native web search is open"],
    build: (generated) => deferredThenEnd(generated, "error500"),
  },
  {
    // The final step answers nothing, so the Stop comes before the deferred result.
    name: "a deferred native web search, then a Stop before its result",
    enters: ["a turn that ends while a deferred native web search is open"],
    build: (generated) => deferredThenEnd(generated, "stop"),
  },
  {
    name: "a native web search that fails",
    enters: ["a native web search that fails"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search_error", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    // The turn's answer never comes: the request after the search's step fails to build.
    name: "an untitled web search result, then retry",
    enters: [
      "an untitled web search result beside a client call",
      "a retry after an untitled web search result",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        untitledSearch: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
            next: "resume",
          }),
        ],
      }),
  },
  {
    // The search's step is the turn's second, with text after its calls and a file it attached.
    name: "an untitled web search result after a step, then a message",
    enters: [
      "an untitled web search result beside a client call",
      "a message after an untitled web search result",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        untitledSearch: true,
        turns: [
          turn({
            steps: [
              step(),
              step({ textAfter: true, calls: ["web_search", "attach_file", "bash"] }),
              step(),
            ],
            next: "message",
          }),
        ],
      }),
  },
  {
    name: "a Stop while the calls after an untitled web search result run, then resume",
    enters: [
      "a Stop while calls ran after an untitled web search result",
      "a resume after a Stop while calls ran",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        untitledSearch: true,
        stopInTools: true,
        callsBeforeStop: 1,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search", "bash", "bash"] })],
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a tool that throws, on Anthropic",
    enters: ["a tool that throws", "an ordinary call of a tool that threw"],
    build: (generated) => oneCall(generated, "fails", "anthropic"),
  },
  {
    name: "a tool that throws, on OpenAI",
    enters: ["a tool that throws", "an ordinary call of a tool that threw"],
    build: (generated) => oneCall(generated, "fails", "openai"),
  },
  {
    // The replay tool of a thrown call's name converts the other calls of that name too.
    name: "a tool that throws once and returns a string once",
    enters: [
      "a tool that throws",
      "an ordinary call of a tool that threw",
      "a thrown error text with a NUL",
    ],
    build: (generated) =>
      chat(generated, {
        turns: [turn({ steps: [step({ calls: ["string_fails", "string_result"] })] }), turn()],
      }),
  },
  {
    name: "two no-progress task_await polls",
    enters: ["a run of no-progress task_await polls"],
    build: (generated) =>
      chat(generated, {
        turns: [
          turn({
            steps: [
              step({ text: null, calls: ["task_await"] }),
              step({ text: null, calls: ["task_await"] }),
            ],
          }),
        ],
      }),
  },
  {
    name: "a tool with model-only notes",
    enters: ["a tool with model-only notes"],
    build: (generated) => oneCall(generated, "notes_tool"),
  },
  {
    name: "a tool that returns undefined",
    enters: ["a tool that returns undefined"],
    build: (generated) => oneCall(generated, "returns_undefined"),
  },
  {
    name: "a 400 before any output, then a message",
    enters: ["an empty reply then a user row"],
    build: (generated) =>
      chat(generated, { turns: [turn({ steps: [], end: "error400", next: "message" })] }),
  },
  {
    // The resume's request sent [CONTINUE] in the attachments row's message; the next rebuild owes it.
    name: "an OpenAI resume after attachments, a 400 before any output, then a message",
    enters: ["an empty reply then a user row"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        turns: [
          turn({ steps: [step({ calls: ["attach_file"] })], end: "error529", next: "resume" }),
          turn({ steps: [], end: "error400", next: "message" }),
          turn(),
        ],
      }),
  },
  {
    name: "an OpenAI reply of reasoning and whitespace, then a message",
    enters: ["an OpenAI reasoning-only reply then a user row"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [turn({ steps: [], final: { reasoning: "signed", answer: "whitespace" } }), turn()],
      }),
  },
  {
    name: "an MCP result without server identity",
    enters: ["an MCP result without server identity"],
    build: (generated) => oneCall(generated, "mcp_noid"),
  },
  {
    name: "deep JSON tool output",
    enters: ["deep JSON tool output"],
    build: (generated) => oneCall(generated, "deep_json"),
  },
  {
    name: "an MCP resource link with a NUL",
    enters: ["an MCP part with a NUL"],
    build: (generated) => oneCall(generated, "mcp_link"),
  },
  {
    // Not the model's text: the user's, which every request carries as typed.
    name: "an image with whitespace-only text, then whitespace before a call",
    enters: ["whitespace-only text in a step with calls", "a user row of whitespace and an image"],
    build: (generated) =>
      chat(generated, {
        turns: [turn({ blankText: true, steps: [step({ text: "whitespace" })] }), turn()],
      }),
  },
  {
    name: "whitespace-only text before a call",
    enters: ["whitespace-only text in a step with calls"],
    build: (generated) =>
      chat(generated, { turns: [turn({ steps: [step({ text: "whitespace" })] })] }),
  },
  {
    name: "MCP Apps context",
    enters: ["MCP Apps context"],
    build: (generated) =>
      chat(generated, { appContext: true, turns: [turn({ view: "zoom3" }), turn()] }),
  },
  {
    name: "a changed MCP Apps context",
    enters: ["MCP Apps context", "a changed MCP Apps context"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ view: "zoom3" }), turn({ view: "zoom4" })],
      }),
  },
  {
    // The failed turn leaves no row, so its user row and the next one meet (class 5).
    name: "a changed MCP Apps context after a 400 before any output",
    enters: ["MCP Apps context", "a changed MCP Apps context", "an empty reply then a user row"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ steps: [], end: "error400", next: "message", view: "zoom3" }),
          turn({ view: "zoom4" }),
        ],
      }),
  },
  {
    // The user row already went out with the old block: the new one goes after it.
    name: "a changed MCP Apps context at a retry after a 500 before any output",
    enters: ["MCP Apps context", "a changed MCP Apps context at a retry"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ steps: [], end: "error500", next: "resume", view: "zoom3" }),
          turn({ view: "zoom4" }),
        ],
      }),
  },
  {
    // The retried row went out with the context but no block of its own: the new block still
    // goes after it.
    name: "a changed MCP Apps context at a retry of a row without a block",
    enters: ["MCP Apps context", "a changed MCP Apps context at a retry"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ view: "zoom3" }),
          turn({ steps: [], end: "error400", next: "resume" }),
          turn({ view: "zoom4" }),
        ],
      }),
  },
  {
    // The row went out with no context at all; the retry still keeps its bytes.
    name: "an MCP Apps context that first appears at a retry",
    enters: ["MCP Apps context", "an MCP Apps context that first appears at a retry"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ steps: [], end: "error500", next: "resume" }), turn({ view: "zoom3" })],
      }),
  },
  {
    // The stopped reply goes out with the resume: the new block goes beside its [CONTINUE]
    // sentinel, on either side (Q10a).
    name: "a changed MCP Apps context at a resume after Stop",
    enters: ["MCP Apps context", "a changed MCP Apps context at a resume", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ end: "stop", next: "resume", view: "zoom3" }), turn({ view: "zoom4" })],
      }),
  },
  {
    // The resume sent the [CONTINUE] sentinel; the retry keeps it and adds the block after it.
    name: "an MCP Apps context at a retry of a resume after Stop",
    enters: [
      "MCP Apps context",
      "an MCP Apps context that first appears at a retry",
      "a changed MCP Apps context at a retry of a resume",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ end: "stop", next: "resume" }),
          turn({ steps: [], end: "error500", next: "resume" }),
          turn({ view: "zoom4" }),
        ],
      }),
  },
  {
    name: "a changed MCP Apps context at each resume and retry after Stop",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context at a resume",
      "a changed MCP Apps context at a retry",
      "a changed MCP Apps context at a retry of a resume",
      "a resume that adds an MCP Apps context beside its [CONTINUE]",
      "a retry of a resume that added an MCP Apps context beside its [CONTINUE]",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ end: "stop", next: "resume", view: "zoom3" }),
          turn({ steps: [], end: "error500", next: "resume", view: "zoom4" }),
          turn({ view: "zoom3" }),
        ],
      }),
  },
  {
    // AgentSession adds a [CONTINUE] row after the complete reply; the block goes on either side
    // of it (Q10a).
    name: "an MCP Apps context at a resume after an answer",
    enters: [
      "MCP Apps context",
      "an MCP Apps context at a resume after an answer",
      "a resume after an answer",
      "a resume that adds an MCP Apps context beside its [CONTINUE]",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ next: "resume", view: "zoom3" }), turn({ view: "zoom4" })],
      }),
  },
  {
    // The retry sends AgentSession's [CONTINUE] row and the block in the order the resume did.
    name: "an MCP Apps context at a resume after an answer, then its retry",
    enters: [
      "MCP Apps context",
      "an MCP Apps context at a resume after an answer",
      "a resume that adds an MCP Apps context beside its [CONTINUE]",
      "a retry of a resume that added an MCP Apps context beside its [CONTINUE]",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ next: "resume", view: "zoom3" }),
          turn({ steps: [], end: "error500", next: "resume", view: "zoom4" }),
          turn(),
        ],
      }),
  },
  {
    // Closed, the rows keep the blocks they sent; reopened with the text sent last, it adds none
    // (decision Q10b).
    name: "an MCP Apps view closes and reopens as sent",
    enters: [
      "MCP Apps context",
      "a closed MCP Apps view",
      "an MCP Apps context that repeats a block already sent",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ view: "zoom3" }), turn({ view: "close" }), turn({ view: "zoom3" })],
      }),
  },
  {
    // Zoom 3 and zoom 4 total the budget and one byte: zoom 3 again sends neither of them.
    name: "an MCP Apps context past the budget",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context",
      "an MCP Apps context past the budget",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        appContextSize: "overBudget",
        turns: [turn({ view: "zoom3" }), turn({ view: "zoom4" }), turn({ view: "zoom3" })],
      }),
  },
  {
    // Each text alone is past the budget: zoom 4 sends no zoom 3 block, and zoom 3 again no zoom 4.
    name: "an MCP Apps context past the budget after one block",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context",
      "an MCP Apps context past the budget",
      "an MCP Apps context past the budget after one block",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        appContextSize: "aloneOverBudget",
        turns: [turn({ view: "zoom3" }), turn({ view: "zoom4" }), turn({ view: "zoom3" })],
      }),
  },
  {
    // The same views at exactly the budget: zoom 3 again keeps both blocks.
    name: "an MCP Apps context at the budget",
    enters: ["MCP Apps context", "a changed MCP Apps context", "an MCP Apps context at the budget"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        appContextSize: "atBudget",
        turns: [turn({ view: "zoom3" }), turn({ view: "zoom4" }), turn({ view: "zoom3" })],
      }),
  },
  {
    // The resume after the Stop sends zoom 4 after the partial row; the resume after the answer
    // sends zoom 3 after it, and both earlier blocks leave.
    name: "an MCP Apps context past the budget at a resume after a block a resume added",
    enters: [
      "MCP Apps context",
      "MCP Apps context at a resume after Stop",
      "an MCP Apps context past the budget",
      "an MCP Apps context past the budget at a resume",
      "an MCP Apps context past the budget after a block a resume added",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        appContextSize: "overBudget",
        turns: [
          turn({ end: "stop", next: "resume", view: "zoom3" }),
          turn({ next: "resume", view: "zoom4" }),
          turn({ view: "zoom3" }),
        ],
      }),
  },
  {
    name: "MCP Apps context before user rows of an image alone, on Anthropic",
    enters: ["MCP Apps context", "an MCP Apps context block on a user row of an image alone"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        appContext: true,
        turns: [turn({ image: "alone", view: "zoom3" }), turn({ image: "alone", view: "zoom4" })],
      }),
  },
  {
    name: "MCP Apps context before a tagged user row of an image alone, on OpenAI",
    enters: [
      "MCP Apps context",
      "an MCP Apps context block on a user row of an image alone",
      "a tagged user row of an image alone",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        appContext: true,
        tagIds: true,
        turns: [turn({ view: "zoom3" }), turn({ image: "alone", view: "zoom4" })],
      }),
  },
  {
    // The block rides on the image row, right after the late row: a block of its own.
    name: "MCP Apps context before a user row of an image alone after a late row, on Anthropic",
    enters: [
      "MCP Apps context",
      "an MCP Apps context block on a user row of an image alone",
      "MCP Apps context before a user row of an image alone after a late row",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        appContext: true,
        turns: [turn({ late: 1, view: "zoom3" }), turn({ image: "alone", view: "zoom4" })],
      }),
  },
  {
    // Each block goes before its image: the first, then the changed one.
    name: "MCP Apps context on user rows of an image alone",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context",
      "an MCP Apps context block on a user row of an image alone",
      "a tagged user row of an image alone",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        tagIds: true,
        turns: [turn({ image: "alone", view: "zoom3" }), turn({ image: "alone", view: "zoom4" })],
      }),
  },
  {
    name: "MCP Apps context, a Stop after a step, then resume",
    enters: ["MCP Apps context", "MCP Apps context at a resume after Stop", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [turn({ end: "stop", next: "resume", view: "zoom3" })],
      }),
  },
  {
    // The switch turn's user row carries the new block; the note goes between them (F5).
    name: "an agent switch at a message that changes the MCP Apps context",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context",
      "an agent switch at a message that adds an MCP Apps context",
      "a turn after an agent switch",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ view: "zoom3" }),
          turn({ agent: "plan", view: "zoom4" }),
          turn({ agent: "plan" }),
        ],
      }),
  },
  {
    // One request adds both at the stopped reply: its [CONTINUE] sentinel and the block, in
    // either order (Q10a), then the note.
    name: "an agent switch at a resume that changes the MCP Apps context",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context at a resume",
      "an agent switch at a resume that adds an MCP Apps context",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ end: "stop", next: "resume", view: "zoom3" }),
          turn({ agent: "plan", view: "zoom4" }),
          turn({ agent: "plan" }),
        ],
      }),
  },
  {
    // The resume sent its block beside the [CONTINUE] sentinel (Q10a); the retry repeats that
    // order, and its note goes after both.
    name: "an agent switch at a retry of a resume that changed the MCP Apps context",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context at a resume",
      "an agent switch at a retry after a resume added an MCP Apps context",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ end: "stop", next: "resume", view: "zoom3" }),
          turn({ steps: [], end: "error500", next: "resume", view: "zoom4" }),
          turn({ agent: "plan" }),
        ],
      }),
  },
  {
    // The resume sent its note after the [CONTINUE] sentinel; the retry's block goes after it.
    name: "a changed MCP Apps context at a retry of a resume that switched agents",
    enters: [
      "MCP Apps context",
      "a changed MCP Apps context at a retry of a resume",
      "an MCP Apps context at a retry after a resume switched agents",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        turns: [
          turn({ end: "stop", next: "resume", view: "zoom3" }),
          turn({ agent: "plan", steps: [], end: "error500", next: "resume" }),
          turn({ agent: "plan", view: "zoom4" }),
        ],
      }),
  },
  {
    // Token Budget tags count the [CONTINUE] row's sequence before the next user row's.
    name: "a Stop before any content, then resume",
    enters: [
      "a resume after Stop",
      "a resume after a Stop that committed nothing",
      "Token Budget item-ID tags",
    ],
    build: (generated) =>
      chat(generated, {
        tagIds: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "none", answer: "whitespace" },
            end: "stop",
            next: "resume",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "the model writes an agent-message tag",
    enters: ["an agent-message label in the model's text"],
    build: (generated) =>
      chat(generated, { turns: [turn({ steps: [step({ text: "agentLookalike" })] })] }),
  },
  {
    // OpenAI sends a stored text item by reference, so the relabelled text must go inline.
    name: "the model writes an agent-message tag after OpenAI reasoning",
    enters: ["an agent-message label in the model's text", "OpenAI item references"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [turn({ steps: [step({ reasoning: "signed", text: "agentLookalike" })] }), turn()],
      }),
  },
  {
    name: "Token Budget tags, a warning and a synthetic row",
    enters: [
      "Token Budget item-ID tags",
      "a tagged user row of an image alone",
      "a budget warning before a user row",
      "a synthetic row before a user row",
      "a message after an answer",
    ],
    build: (generated) =>
      chat(generated, {
        tagIds: true,
        turns: [turn({ image: "alone" }), turn({ before: ["warning", "synthetic"] })],
      }),
  },
  {
    name: "a display-only row and a rejected row before a message",
    enters: [
      "a display-only row before a user row",
      "a budget-rejected row before a user row",
      "a message after an answer",
    ],
    build: (generated) =>
      chat(generated, { turns: [turn(), turn({ before: ["hidden", "rejected"] })] }),
  },
  {
    // placeRowsAfterTheTurnThatMissedThem moves both after the reply their request missed.
    name: "two rows written between a request and its reply",
    enters: ["two rows written between a request and its reply", "Token Budget item-ID tags"],
    build: (generated) => chat(generated, { tagIds: true, turns: [turn({ late: 2 }), turn()] }),
  },
  {
    name: "a result shaped like an image tool's",
    enters: ["a result shaped like an image tool's", "a message after an answer"],
    build: (generated) =>
      chat(generated, { turns: [turn({ steps: [step({ calls: ["image_like"] })] }), turn()] }),
  },
  {
    name: "a turn an older build wrote, on Anthropic with thinking",
    enters: ["a turn an older build wrote", "an older build's thinking signature"],
    build: (generated) =>
      chat(generated, { wire: "anthropic", thinking: true, legacy: true, turns: [turn()] }),
  },
  {
    name: "Anthropic thinking signed, redacted and unsigned, then a message",
    enters: [
      "redacted thinking before a rebuild",
      "unsigned thinking in a step with calls",
      "a message after an answer",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed", calls: ["bash"] }),
              step({ reasoning: "redacted", text: null, calls: ["bash"] }),
              step({ reasoning: "unsigned", calls: ["bash"] }),
            ],
            final: { reasoning: "redacted", answer: "text" },
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a turn an older build wrote, then a native web search",
    enters: ["a turn an older build wrote", "an older build's thinking before a native web search"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        legacy: true,
        turns: [turn({ steps: [step({ reasoning: "signed", calls: ["web_search", "bash"] })] })],
      }),
  },
  {
    name: "a resume answered with thinking the wire drops, then a message",
    enters: [
      "a resume after Stop",
      "a resume answered with thinking the wire drops, then a user row",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "text" },
            end: "stop",
            next: "resume",
          }),
          turn({ steps: [], final: { reasoning: "unsigned", answer: "whitespace" } }),
        ],
      }),
  },
  {
    // The second resume's request ends with [CONTINUE] after turn 0's row, not after its newest.
    name: "a Stop after a step, an OpenAI resume stopped during thinking, then resume",
    enters: [
      "a resume after Stop",
      "a Stop during thinking",
      "a resume after a row the rebuild drops, after a partial row",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [
          turn({ end: "stop", next: "resume" }),
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "none" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a turn an older build wrote, on OpenAI",
    enters: ["a turn an older build wrote"],
    build: (generated) => chat(generated, { wire: "openai", legacy: true, turns: [turn()] }),
  },
  {
    name: "plan, exec, then plan again",
    enters: ["a turn after an agent switch", "a plan handoff, then a new plan"],
    build: (generated) =>
      chat(generated, {
        turns: [turn({ agent: "plan" }), turn({ agent: "exec" }), turn({ agent: "plan" })],
      }),
  },
  {
    name: "exec answers, a plan turn fails before any output, then exec",
    enters: [
      "a switch turn that leaves no reply row",
      "an agent switch right after a turn that left no reply row",
    ],
    build: (generated) =>
      chat(generated, {
        turns: [
          turn(),
          turn({ agent: "plan", steps: [], end: "error400", next: "message" }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop in exec's answer, a plan resume fails before any output, then an exec resume",
    enters: [
      "a switch turn that leaves no reply row",
      "an agent switch right after a turn that left no reply row",
    ],
    build: (generated) =>
      chat(generated, {
        turns: [
          turn({ steps: [], end: "stop", next: "resume" }),
          turn({ agent: "plan", steps: [], end: "error500", next: "resume" }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop in exec's answer, a plan resume fails before any output, then an exec message",
    enters: [
      "a switch turn that leaves no reply row",
      "an agent switch right after a turn that left no reply row",
    ],
    build: (generated) =>
      chat(generated, {
        turns: [
          turn({ steps: [], end: "stop", next: "resume" }),
          turn({ agent: "plan", steps: [], end: "error400", next: "message" }),
          turn(),
        ],
      }),
  },
  {
    name: "a 400 before any output in exec, then plan",
    enters: ["an agent change before any reply"],
    build: (generated) =>
      chat(generated, {
        turns: [turn({ steps: [], end: "error400", next: "message" }), turn({ agent: "plan" })],
      }),
  },
  {
    name: "OpenAI reasoning and text before a call",
    enters: ["OpenAI item references"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [turn({ steps: [step({ reasoning: "signed" })] })],
      }),
  },
  {
    name: "a turn an older build wrote with image_generate in text deltas, on Anthropic",
    enters: [
      "a turn an older build wrote",
      "an older build's image_generate result, which has no source",
      "an older build's texts in more than one part",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        legacy: true,
        legacyTool: "image_generate",
        legacyTextDeltas: true,
      }),
  },
  {
    name: "a turn an older build wrote with image_generate in text deltas, on OpenAI",
    enters: [
      "a turn an older build wrote",
      "an older build's image_generate result, which has no source",
      "an older build's texts in more than one part",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        legacy: true,
        legacyTool: "image_generate",
        legacyTextDeltas: true,
      }),
  },
  {
    name: "a Stop during OpenAI reasoning after a step with calls, then resume",
    enters: [
      "a resume after Stop",
      "a Stop that cut an OpenAI reasoning item before its encrypted content",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" })],
            final: { reasoning: "unsigned", answer: "none" },
            end: "stop",
            next: "resume",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop while an MCP call and an attachment run after a step, then resume, on Anthropic",
    enters: [
      "a resume after Stop",
      "a resume after a Stop while calls ran",
      "a Stop while an MCP call ran",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        stopInTools: true,
        turns: [
          turn({
            steps: [step(), step({ calls: ["mcp_text", "attach_file"], textAfter: true })],
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a Stop while the only step's calls run, then a message, on OpenAI",
    enters: [
      "a message after Stop",
      "a message after a Stop while calls ran",
      "a Stop while the calls of a row's only step ran",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        stopInTools: true,
        turns: [
          turn({
            steps: [step({ text: null, calls: ["bash", "fails", "mcp_image"] })],
            end: "stop",
            next: "message",
          }),
        ],
      }),
  },
  {
    name: "a Stop during a step's second call after its first returned, on Anthropic",
    enters: ["a resume after a Stop while calls ran", "a Stop after a call of its step returned"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        stopInTools: true,
        callsBeforeStop: 1,
        turns: [
          turn({
            steps: [step({ calls: ["mcp_text", "bash", "fails"] })],
            end: "stop",
            next: "resume",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop during a step's third call after an attachment and a throw, on OpenAI",
    enters: [
      "a message after a Stop while calls ran",
      "a Stop after a call of its step returned",
      "a Stop after a call that returned media",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        stopInTools: true,
        callsBeforeStop: 2,
        turns: [
          turn({
            steps: [step({ text: null, calls: ["attach_file", "fails", "bash_ansi"] })],
            end: "stop",
            next: "message",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop after an attachment returned, on Anthropic",
    enters: ["a Stop after a call of its step returned", "a Stop after a call that returned media"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        stopInTools: true,
        callsBeforeStop: 1,
        turns: [
          turn({
            steps: [step({ calls: ["attach_file", "mcp_image"], textAfter: true })],
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    // The rejected call never runs: the Stop comes during the call after it, then the one before.
    name: "a Stop while calls run beside a rejected input, on Anthropic",
    enters: ["a Stop while calls ran beside a rejected input", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        stopInTools: true,
        turns: [
          turn({
            steps: [step({ calls: ["deep_input", "bash"] })],
            end: "stop",
            next: "resume",
          }),
          turn({ steps: [step({ calls: ["bash", "deep_input"] })], end: "stop", next: "message" }),
        ],
      }),
  },
  {
    name: "a Stop while a call runs after a rejected input, on OpenAI",
    enters: [
      "a Stop while calls ran beside a rejected input",
      "a Stop after a call of its step returned",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        stopInTools: true,
        callsBeforeStop: 1,
        turns: [
          turn({
            steps: [step({ text: null, calls: ["deep_input", "mcp_text", "bash"] })],
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    // A step of calls whose streamed input is not an object runs none of them: the tool's object
    // schema rejects each one, and every request carries its input as {}. With no text, the
    // assistant row holds these calls alone.
    name: "a step of calls whose streamed inputs are not objects, on Anthropic",
    enters: [
      "a streamed tool input that is an array",
      "a streamed tool input that is null",
      "a streamed tool input that is a string",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        turns: [
          turn({
            steps: [step({ text: null, calls: ["array_input", "null_input", "string_input"] })],
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a step of calls whose streamed inputs are not objects, on OpenAI",
    enters: [
      "a streamed tool input that is an array",
      "a streamed tool input that is null",
      "a streamed tool input that is a string",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        turns: [
          turn({ steps: [step({ calls: ["array_input", "null_input", "string_input"] })] }),
          turn(),
        ],
      }),
  },
  {
    // A step of rejected calls alone runs none, so its turn's Stop comes in the answer.
    name: "a Stop after a step of rejected inputs alone, on Anthropic",
    enters: ["a resume after Stop", "a streamed tool input over the bound"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        stopInTools: true,
        turns: [
          turn({ steps: [step({ calls: ["deep_input"] })], end: "stop", next: "resume" }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop while the calls after signed thinking run, then resume, on Anthropic",
    enters: ["a resume after a Stop while calls ran", "a Stop while calls ran after thinking"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        stopInTools: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", text: null, calls: ["bash"] })],
            end: "stop",
            next: "resume",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop while the calls after a native web search and its thinking run, on Anthropic",
    enters: [
      "a resume after a Stop while calls ran",
      "a Stop while calls ran after a native web search",
      "a Stop while calls ran after thinking",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        stopInTools: true,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed" }),
              step({ reasoning: "signed", text: null, calls: ["web_search", "mcp_text"] }),
            ],
            end: "stop",
            next: "resume",
          }),
          turn(),
        ],
      }),
  },
  {
    name: "a Stop while the calls after a native web search run, thinking only before it",
    enters: [
      "a message after a Stop while calls ran",
      "a Stop while calls ran after a native web search",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        stopInTools: true,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed" }),
              step({ reasoning: "none", text: null, calls: ["web_search", "bash"] }),
            ],
            end: "stop",
            next: "message",
          }),
        ],
      }),
  },
  {
    name: "a Stop while the call beside a deferred native web search runs, then resume",
    enters: [
      "a resume after a Stop while calls ran",
      "a Stop while the calls beside a deferred native web search ran",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        stopInTools: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search_deferred", "bash"] })],
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    // As "every native web search kind, then a switch to another client", on OpenRouter.
    name: "every native web search kind, then a switch to Claude through OpenRouter",
    enters: ["a switch to Claude through OpenRouter after a native web search"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        switchClient: true,
        switchTo: "openrouter",
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed", calls: ["web_search", "bash"] }),
              step({ reasoning: "signed", calls: ["web_search_error", "bash"] }),
              step({ reasoning: "signed", calls: ["web_search_deferred", "bash"] }),
            ],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "a deferred native web search, then a 500, then a switch to Claude through OpenRouter",
    enters: ["a switch to Claude through OpenRouter after a deferred native web search left open"],
    build: (generated) => ({
      ...deferredThenEnd(generated, "error500"),
      switchClient: true,
      switchTo: "openrouter",
    }),
  },
  {
    // The deferred search's result opens the answer's step.
    name: "every native web search kind, then a switch to another client",
    enters: [
      "a switch to another client after a native web search",
      "a switch to another client after a native web search that fails",
      "a switch to another client after a deferred native web search's result",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        switchClient: true,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed", calls: ["web_search", "bash"] }),
              step({ reasoning: "signed", calls: ["web_search_error", "bash"] }),
              step({ reasoning: "signed", calls: ["web_search_deferred", "bash"] }),
            ],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "a deferred native web search, then a 500, then a switch to another client",
    enters: ["a switch to another client after a deferred native web search left open"],
    build: (generated) => ({ ...deferredThenEnd(generated, "error500"), switchClient: true }),
  },
  {
    name: "a Stop while the call beside a deferred native web search runs, then a switch to another client",
    enters: [
      "a switch to another client after a deferred native web search left open",
      "a switch to another client after a Stop while the calls beside a deferred search ran",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        stopInTools: true,
        switchClient: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search_deferred", "bash"] })],
            end: "stop",
            next: "message",
          }),
        ],
      }),
  },
  {
    name: "an untitled web search result, then retry, then a switch to another client",
    enters: ["a switch to another client after an untitled web search result"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        untitledSearch: true,
        switchClient: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["web_search", "bash"] })],
            final: { reasoning: "signed", answer: "text" },
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "an older build's output over the bound, on Anthropic",
    enters: ["an older build's row with a payload over the bound", "an output over the bound"],
    build: (generated) =>
      chat(generated, { wire: "anthropic", deepRow: [deepCall({ output: deep() })] }),
  },
  {
    name: "an older build's output over the bound, on OpenAI",
    enters: ["an older build's row with a payload over the bound", "an output over the bound"],
    build: (generated) =>
      chat(generated, { wire: "openai", deepRow: [deepCall({ output: deep() })] }),
  },
  {
    name: "an older build's input over the bound, on Anthropic",
    enters: ["an older build's row with a payload over the bound", "an input over the bound"],
    build: (generated) =>
      chat(generated, { wire: "anthropic", deepRow: [deepCall({ input: deep() })] }),
  },
  {
    name: "an older build's input over the bound, on OpenAI",
    enters: ["an older build's row with a payload over the bound", "an input over the bound"],
    build: (generated) =>
      chat(generated, { wire: "openai", deepRow: [deepCall({ input: deep() })] }),
  },
  {
    name: "an older build's output at the bound",
    enters: ["an output at the bound"],
    build: (generated) =>
      chat(generated, { deepRow: [deepCall({ output: deep({ over: false }) })] }),
  },
  {
    name: "an older build's input at the bound",
    enters: ["an input at the bound"],
    build: (generated) =>
      chat(generated, { deepRow: [deepCall({ input: deep({ over: false }) })] }),
  },
  {
    name: "an older build's chains of arrays, deep in a later child",
    enters: [
      "an older build's row with a payload over the bound",
      "an output over the bound",
      "an input over the bound",
      "a chain of arrays over the bound",
      "the depth reached in a later child",
    ],
    build: (generated) => {
      const payload = deep({ container: "array", branch: "later" });
      return chat(generated, { deepRow: [deepCall({ input: payload, output: payload })] });
    },
  },
  {
    name: "an older build's nested call over the bound",
    enters: [
      "an older build's row with a payload over the bound",
      "a nested call's input over the bound",
      "a nested call's output over the bound",
    ],
    build: (generated) =>
      chat(generated, { deepRow: [deepCall({ nested: { input: deep(), output: deep() } })] }),
  },
  {
    name: "an older build's tool parts, one over the bound",
    enters: [
      "an older build's row with a payload over the bound",
      "an output over the bound",
      "a tool part over the bound beside shallow ones",
    ],
    build: (generated) =>
      chat(generated, { deepRow: [deepCall(), deepCall({ output: deep() }), deepCall()] }),
  },
  {
    name: "an older build's deep key other than input and output",
    enters: [
      "an older build's row with a payload over the bound",
      "a deep key other than input and output",
    ],
    build: (generated) => chat(generated, { deepRow: [deepCall({ extra: deep() })] }),
  },
  {
    // The row's own results (no invalid-input error), so only sanitizeToolInputs makes each
    // input an object: blankInvalidToolCallInputs blanks only the calls the SDK rejected.
    name: "an older build's tool inputs that are no object, on Anthropic",
    enters: [
      "an older build's tool input that is an array",
      "an older build's tool input that is null",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        deepRow: [deepCall({ nonObject: "array" }), deepCall({ nonObject: "null" })],
      }),
  },
  {
    name: "an older build's tool inputs that are no object, on OpenAI",
    enters: [
      "an older build's tool input that is an array",
      "an older build's tool input that is null",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        deepRow: [deepCall({ nonObject: "array" }), deepCall({ nonObject: "null" })],
      }),
  },
  {
    name: "a direct build over rows without metadata",
    enters: ["direct: a user row without metadata", "direct: an assistant row without metadata"],
    build: (generated) =>
      chat(generated, {
        corrupt: ["a user row without metadata", "an assistant row without metadata"],
      }),
  },
  {
    // Only an Anthropic build searches the rows for a thinking-strip receipt (findLatestReceipt),
    // so the assistant row without metadata reaches that search on Anthropic alone.
    name: "a direct build over rows without metadata, on Anthropic",
    enters: ["direct: a user row without metadata", "direct: an assistant row without metadata"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        corrupt: ["a user row without metadata", "an assistant row without metadata"],
      }),
  },
  {
    name: "a direct build over MCP results missing or unreadable",
    enters: ["direct: a missing MCP result", "direct: an MCP result it cannot read"],
    build: (generated) =>
      chat(generated, { corrupt: ["a missing MCP result", "an MCP result it cannot read"] }),
  },
  {
    name: "a direct build over inputs, image results and reasoning data of other shapes",
    enters: [
      "direct: tool inputs that are no object",
      "direct: an image tool result of other shapes",
      "direct: reasoning replay data of other types",
    ],
    build: (generated) =>
      chat(generated, {
        corrupt: [
          "tool inputs that are no object",
          "an image tool result of other shapes",
          "reasoning replay data of other types",
        ],
      }),
  },
  {
    name: "a direct build over step boundaries out of order",
    enters: ["direct: step boundaries out of order"],
    build: (generated) => chat(generated, { corrupt: ["step boundaries out of order"] }),
  },
  {
    name: "a direct build over a tool part with its output redacted",
    enters: ["direct: a tool part with its output redacted"],
    build: (generated) => chat(generated, { corrupt: ["a tool part with its output redacted"] }),
  },
  {
    // recordedRequestContext keeps no block of another shape (isAfterBlock), so none is sent.
    name: "a direct build over an MCP Apps context record of other shapes",
    enters: ["direct: an MCP Apps context record of other shapes"],
    build: (generated) =>
      chat(generated, { corrupt: ["an MCP Apps context record of other shapes"] }),
  },
  {
    // The record's blocks all fall away (an empty `after`), so the newest sent block is none and
    // the live context goes in.
    name: "a direct build with a live MCP Apps context over a record of other shapes",
    enters: [
      "direct: an MCP Apps context record of other shapes",
      "direct: an MCP Apps context record of other shapes, with a live context",
    ],
    build: (generated) =>
      chat(generated, {
        appContext: true,
        corrupt: ["an MCP Apps context record of other shapes"],
        turns: [turn({ view: "zoom3" })],
      }),
  },
  {
    name: "a direct build with a live MCP Apps context over rows that all leave the request",
    enters: ["direct: rows that all leave the request, with a live MCP Apps context"],
    build: (generated) =>
      chat(generated, { appContext: true, allRowsLeave: true, turns: [turn({ view: "zoom3" })] }),
  },
  {
    name: "a resume build over rows that all leave the request, with no MCP Apps context",
    enters: ["direct: rows that all leave the request, with no MCP Apps context"],
    build: (generated) => chat(generated, { appContext: false, allRowsLeave: true }),
  },
  {
    name: "a direct build over an assistant row with nothing to send before every other row",
    enters: ["direct: an assistant row with nothing to send before every other row"],
    build: (generated) => chat(generated, { corrupt: ["an assistant row with nothing to send"] }),
  },
  {
    name: "a streamed tool input over the bound, on Anthropic",
    enters: ["a streamed tool input over the bound", "a message after an answer"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        turns: [turn({ steps: [step({ calls: ["deep_input", "bash"] })] }), turn()],
      }),
  },
  {
    // The request after the step fails to build (F2 in-turn): the message's rebuild is the first
    // request that carries the call.
    name: "a streamed tool input over the bound beside an untitled web search result, then a message",
    enters: [
      "a streamed tool input over the bound beside an untitled web search result",
      "a streamed tool input over the bound",
      "a message after an untitled web search result",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        untitledSearch: true,
        turns: [turn({ steps: [step({ calls: ["deep_input", "web_search"] })], next: "message" })],
      }),
  },
  {
    // OpenAI names the step's reasoning and text by item_reference in-turn, its calls inline.
    name: "a streamed tool input over the bound after reasoning, on OpenAI",
    enters: ["a streamed tool input over the bound", "OpenAI item references"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        turns: [turn({ steps: [step({ reasoning: "signed", calls: ["bash", "deep_input"] })] })],
      }),
  },
  {
    name: "tool media, then a 413 and its retry, on Anthropic",
    enters: ["a retry after a 413", "older tool media at a request after a 413"],
    build: (generated) => mediaThen413(generated, "anthropic"),
  },
  {
    name: "tool media, then a 413 and its retry, on OpenAI",
    enters: ["a retry after a 413", "older tool media at a request after a 413"],
    build: (generated) => mediaThen413(generated, "openai"),
  },
  {
    // The retry completes, so the final wake builds without the drop.
    name: "tool media, a 413, a retry that completes, then a message, on Anthropic",
    enters: [
      "a retry after a 413",
      "older tool media at a request after a 413",
      "older tool media after the turn that completed after a 413",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        tooLarge: true,
        turns: [
          turn({ steps: [step({ calls: ["attach_file", "mcp_image", "bash"] })] }),
          turn({ steps: [step({ calls: ["attach_file"] })], end: "error400", next: "resume" }),
          turn({ steps: [step({ calls: ["attach_file"] })] }),
        ],
      }),
  },
  {
    name: "tool media, a 413 before any output, then a message that completes, on OpenAI",
    enters: [
      "a message after a 413",
      "older tool media at a request after a 413",
      "older tool media after the turn that completed after a 413",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        tooLarge: true,
        turns: [
          turn({ steps: [step({ calls: ["attach_file", "mcp_image", "bash"] })] }),
          turn({ steps: [], end: "error400", next: "message" }),
          turn({ steps: [step({ calls: ["attach_file"] })] }),
        ],
      }),
  },
  {
    // The final wake's rebuild reads the drop's record from the whitespace reply's row.
    name: "tool media, a 413 before any output, then a message answered with whitespace, on Anthropic",
    enters: [
      "a message after a 413",
      "older tool media at a request after a 413",
      "older tool media after a 413's drop ended with an empty reply",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        tooLarge: true,
        turns: [
          turn({ steps: [step({ calls: ["attach_file", "mcp_image", "bash"] })] }),
          turn({ steps: [], end: "error400", next: "message" }),
          turn({ steps: [], final: { reasoning: "none", answer: "whitespace" } }),
        ],
      }),
  },
  {
    name: "a reply of thinking alone, then a final wake with thinking off",
    enters: ["thinking turned off after a reply of thinking alone", "a message after an answer"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({ steps: [], final: { reasoning: "signed", answer: "none" } }),
          turn({ final: { reasoning: "redacted", answer: "whitespace" } }),
        ],
      }),
  },
  {
    name: "a plan Stop in thinking alone, an exec resume, then a final wake with thinking off",
    enters: [
      "thinking turned off after a switch note that followed a partial row of thinking alone",
      "a turn after an agent switch",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            agent: "plan",
            steps: [],
            final: { reasoning: "signed", answer: "whitespace" },
            end: "stop",
            next: "resume",
          }),
          turn({ agent: "exec" }),
        ],
      }),
  },
  {
    name: "a Stop in thinking alone, a message, a native web search, then thinking off",
    enters: [
      "thinking turned off after a reply of thinking alone",
      "thinking turned off after a reply of thinking alone, then a native web search",
      "a message after Stop",
      "a native web search",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({ steps: [], final: { reasoning: "signed", answer: "none" }, end: "stop" }),
          turn({ steps: [step({ reasoning: "signed", calls: ["web_search", "bash"] })] }),
          // Its requests come after the search and send turn 0's thinking as the turn sent it.
          turn(),
        ],
      }),
  },
  {
    name: "a Stop in a later step of thinking alone, then a resume with thinking off",
    enters: [
      "thinking turned off after a reply of thinking alone",
      "thinking turned off after a Stop in a later step of thinking alone",
      "a resume after Stop",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" })],
            final: { reasoning: "redacted", answer: "whitespace" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a Stop in thinking alone after an attach_file result, then a resume with thinking off",
    enters: [
      "thinking turned off after a reply of thinking alone",
      "thinking turned off after a Stop in a later step of thinking alone",
      "thinking turned off after a Stop in thinking alone after a tool-media row",
      "a resume after Stop",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed", calls: ["attach_file"] })],
            final: { reasoning: "redacted", answer: "whitespace" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a reply of thinking alone, a resume, then thinking off",
    enters: [
      "thinking turned off after a reply of thinking alone",
      "thinking turned off after a resume of a reply of thinking alone",
      "a resume after an answer",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "none" },
            end: "answer",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "a Stop in thinking alone, a resume that changes the MCP Apps context, then thinking off",
    enters: [
      "thinking turned off after a reply of thinking alone",
      "thinking turned off after a resume added an MCP Apps context after a partial row of thinking alone",
      "a changed MCP Apps context at a resume",
      "a resume after Stop",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        appContext: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "none" },
            end: "stop",
            next: "resume",
            view: "zoom3",
          }),
          turn({ view: "zoom4" }),
        ],
      }),
  },
  {
    name: "a Stop in a reply of thinking alone, then a resume with thinking off",
    enters: ["thinking turned off after a reply of thinking alone", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [],
            final: { reasoning: "signed", answer: "none" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "signed and redacted thinking, then a final wake with thinking off",
    enters: ["thinking turned off after thinking went out"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" }), step({ reasoning: "redacted" })],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "tool media, a 413, its retry, then a final wake with thinking off",
    enters: [
      "thinking turned off after a 413's omission notes went out",
      "older tool media after the turn that completed after a 413",
    ],
    build: (generated) => ({
      ...mediaThen413(generated, "anthropic"),
      thinking: true,
      finalThinkingOff: true,
      turns: [...mediaThen413(generated, "anthropic").turns, turn()],
    }),
  },
  {
    name: "signed and redacted thinking, a turn with thinking off, then thinking back on",
    enters: [
      "thinking turned back on after thinking went out",
      "thinking turned back on after a turn with thinking off ran tools",
      "thinking turned off after thinking went out",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        thinkingBackOn: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" }), step({ reasoning: "redacted" })],
            final: { reasoning: "signed", answer: "text" },
          }),
          turn({ steps: [step({ calls: ["attach_file", "bash"] })] }),
        ],
      }),
  },
  {
    name: "a reply of thinking alone, a turn with thinking off, then thinking back on",
    enters: [
      "thinking turned back on after a reply of thinking alone",
      "thinking turned off after a reply of thinking alone",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        thinkingBackOn: true,
        turns: [turn({ steps: [], final: { reasoning: "signed", answer: "none" } }), turn()],
      }),
  },
  {
    name: "signed thinking, a Stop with thinking off, then a resume with thinking back on",
    enters: ["thinking turned back on after thinking went out", "a resume after Stop"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        finalThinkingOff: true,
        thinkingBackOn: true,
        turns: [
          turn({ steps: [step({ reasoning: "signed" })] }),
          turn({ end: "stop", next: "resume" }),
        ],
      }),
  },
  {
    name: "an older build's turn, a turn with thinking off, then thinking back on",
    enters: ["thinking turned back on after an older build's thinking alone"],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        thinking: true,
        legacy: true,
        finalThinkingOff: true,
        thinkingBackOn: true,
        turns: [turn()],
      }),
  },
  {
    name: "OpenAI reasoning, then a final wake with thinking off",
    enters: ["thinking turned off on OpenAI after reasoning went out"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        finalThinkingOff: true,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed" }),
              step({ reasoning: "signed", calls: ["mcp_text"] }),
            ],
            final: { reasoning: "signed", answer: "text" },
          }),
        ],
      }),
  },
  {
    name: "OpenAI reasoning, a turn with thinking off, then thinking back on",
    enters: [
      "thinking turned back on on OpenAI",
      "thinking turned off on OpenAI after reasoning went out",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        finalThinkingOff: true,
        thinkingBackOn: true,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" })],
            final: { reasoning: "signed", answer: "text" },
          }),
          turn({ steps: [step({ calls: ["attach_file"] })] }),
        ],
      }),
  },
  {
    name: "OpenAI reasoning steps without server-side storage, then a message",
    enters: ["a reasoning step on OpenAI without server-side storage", "a message after an answer"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        store: false,
        turns: [
          turn({
            steps: [
              step({ reasoning: "signed" }),
              step({ reasoning: "signed", calls: ["mcp_text"] }),
            ],
            final: { reasoning: "signed", answer: "text" },
          }),
          turn({ steps: [step({ reasoning: "signed" })] }),
        ],
      }),
  },
  {
    name: "OpenAI without server-side storage: a Stop after reasoning, then resume",
    enters: [
      "a reasoning step on OpenAI without server-side storage",
      "a Stop after reasoning on OpenAI without server-side storage",
      "a resume after Stop",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        thinking: true,
        store: false,
        turns: [
          turn({
            steps: [step({ reasoning: "signed" })],
            final: { reasoning: "signed", answer: "text" },
            end: "stop",
            next: "resume",
          }),
        ],
      }),
  },
  {
    name: "calls whose tools leave the tool set, on Anthropic",
    enters: [
      "a call whose tool left the tool set",
      "an MCP call whose tool left the tool set",
      "a native web search whose tool left the tool set",
    ],
    build: (generated) =>
      chat(generated, {
        wire: "anthropic",
        toolsChange: true,
        turns: [
          turn({
            steps: [
              step({ calls: ["mcp_text", "attach_file"] }),
              step({ reasoning: "signed", calls: ["web_search", "bash"] }),
            ],
          }),
          turn({ steps: [step({ calls: ["mcp_image"] })] }),
        ],
      }),
  },
  {
    name: "calls whose tools leave the tool set, then a Stop, on OpenAI",
    enters: ["a call whose tool left the tool set", "an MCP call whose tool left the tool set"],
    build: (generated) =>
      chat(generated, {
        wire: "openai",
        toolsChange: true,
        turns: [
          turn({ steps: [step({ calls: ["mcp_text", "fails"] })] }),
          turn({ steps: [step({ calls: ["notes_tool"] })], end: "stop", next: "resume" }),
        ],
      }),
  },
];

const histories = {
  arbitrary: chatArb,
  runs: 4,
  fixedSeeds: [1],
  bases: 1,
  states: ALL_STATES,
  constructed: CONSTRUCTED,
};

// ---------------------------------------------------------------------------------------------
// Laws: each statement, its authority and its limits, as the oracle stated them.
// ---------------------------------------------------------------------------------------------

const LAW_REQUEST_PREFIX_NEXT_REQUEST_REPEATS_THE_LAST = defineLaw({
  id: "request-prefix-next-request-repeats-the-last",
  law: {
    statement:
      "For every chat and every rebuild point (next user message, resume after Stop, reload, retry after a provider error), the first request rebuilt from chat.jsonl starts with the bytes of the last request the turn sent plus that step's response (after a short fixed normalization list: cache-marker positions, Anthropic `caller: {type:\"direct\"}`, the OpenAI reference form per D12, and an OpenAI reasoning item's id on a request without server-side storage (store=false, including Codex OAuth's forced store=false)), and then adds only new content.",
    authority: `The contract texts, cited by symbol: anthropicThinkingReplay.ts, markAnthropicThinkingStrip's doc ("the next turn's rebuild sends the bytes the turn sent"); providerOutputSanitization.ts, sanitizeUnknownForProviderOutput's doc ("The next turn must repeat the exact bytes the previous turn's steps sent"); promptCachePrefix.inTurnVsRebuild.test.ts, expectNextTurnExtendsLastStep's doc ("the next turn's first request repeats the previous turn's LAST step request ... then appends"); internalToolResultFields.ts, readModelOnlyToolNotifications's doc ("the next turn must resend the tool_result bytes the in-turn step sent"); mcpModelOutput.ts, prepareMcpReplay's doc ("convert MCP and thrown-tool results the way their in-turn step did"); messagePipeline.ts, convertMessagesForProvider's preserved-thinking comment ("Removed blocks must never come back"). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} Its domain excludes a row an older build wrote with a tool payload deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH: every rebuild sends the rejection text in that payload's place, not the bytes that build sent, and L6 covers it (${DECISION}, D4). A turn's new content is its last response, a result for each call a Stop left running (the failed result INTERRUPTED_TOOL_RESULT, ${DECISION_Q}, Q3c) beside the result of each call of that step that returned before it (owed by the call it answers: no request carried it, and what a tool's result looks like is the tool's) and the row of their media, and the rows that start the next turn: its user row, or the [CONTINUE] row a resume adds (AgentSession's after a complete reply, addInterruptedSentinel's after a row StreamManager left partial), and the turn's new MCP Apps context block. Decision 10 keeps a block on the user row it first rode on, so a context the view left unchanged adds none. By L1, a block a request adds where its rows already went out (a retry of a user row, a resume after a reply, a retry of a resume) goes after the bytes the last request sent, and every later rebuild repeats it there. ${Q10A} ${Q10B} ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: checkPrefix,
});

const LAW_REQUEST_PREFIX_STEPS_ONLY_APPEND = defineLaw({
  id: "request-prefix-steps-only-append",
  law: {
    statement:
      "For every turn, each in-turn request starts with the previous step's request plus that step's response and results, except at a thinking-strip receipt the turn wrote (moves forward only).",
    authority: `promptCachePrefixMonitor.ts:4-6; promptCachePrefix.inTurnVsRebuild.test.ts:812, :873. The AI SDK sends a failed request again on a retryable status (maxRetries 2), so a 500 or 529 sends the same bytes three times and a 400 once (observed). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} A result is judged whole where a decision states its bytes (a thrown error's \`Error: boom\`, ${DECISION}, decision 2), and otherwise by what it answers (its kind and call id) and whether it is the AI SDK's tool error (a call whose tool threw or whose input Xum rejected); its content is the tool's, and L3 holds the rebuild to it. ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: checkAppendOnly,
});

const LAW_REQUEST_PREFIX_SAME_CONVERSATION = defineLaw({
  id: "request-prefix-same-conversation",
  law: {
    statement:
      "For every rebuild, each step the turn ran is one assistant message with its text, thinking and calls in the order produced; each call has exactly one result right after its message, with the same content and the same error flag the turn sent (a call a Stop left running: a failed result that says it was interrupted); no turn vanishes; two user rows stay two (on Anthropic separate blocks, see D5; on OpenAI separate input items, see F4); an OpenAI reasoning item's id on a request without server-side storage (store=false, including Codex OAuth's forced store=false) is not compared.",
    authority: `The provider documents that tool results answer the calls of the message right before them, and thinking blocks go back unmodified (Anthropic tool use and extended thinking pages). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} A result's content is the one the turn sent, read from the turn's requests; the model does not say what a tool's result looks like. A call of the step a Stop came during that returned before it (a step's calls run one at a time, withSequentialExecution) has a result no request carried, so it is judged by the call it answers here, and its bytes by L1 on every later rebuild. A call a Stop left running has no result any request sent: the model owes INTERRUPTED_TOOL_RESULT in the form the AI SDK writes a tool's error text (Anthropic: the text with \`is_error: true\`; OpenAI: \`{"error": text}\` as the output; observed in @ai-sdk/anthropic and @ai-sdk/openai and in the request bodies here; ${DECISION_Q}, Q3c). ${Q10A} ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: checkConversation,
});

const LAW_REQUEST_PREFIX_RELOAD_CHANGES_NOTHING = defineLaw({
  id: "request-prefix-reload-changes-nothing",
  law: {
    statement:
      "Rebuilding in the live process and with a fresh HistoryService give the same bytes.",
    authority: `AGENTS.md: a restart must not change what a workspace sends (self-healing reads at load time). ${DECISIONS}`,
    limits: `${SCOPE} The two rebuilds share one Config and one process; a restart with other settings is not generated. ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkReload(plan, observations),
});

const LAW_REQUEST_PREFIX_NO_THROW = defineLaw({
  id: "request-prefix-no-throw",
  law: {
    statement: `For every history StreamManager can write (partial rows from Stop / provider error included), and every history holding rows no current writer writes (corrupt rows, rows without metadata), building the request does not throw; over those rows, each tool call of the request it builds has exactly one result, in the message right after the call's own (messagePipeline.tear.test.ts's "tool calls answered in place", held over Q2's rows). ${CONTEXT_ALONE_RULE}`,
    authority: `AGENTS.md: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION_Q}: (Q2) L5 covers corrupt rows and rows without metadata that no current writer writes; the oracle feeds such rows directly (Option A). ${DECISION_R7}: (decision 10, a new clause, Option A) "${CONTEXT_ALONE_RULE}" One result per call is messagePipeline.tear.test.ts's law "tool calls answered in place" (every tool_use is answered in the next message, for every history, well-formed or corrupt), held here over Q2's rows, which that test does not generate; L3 says the same of the generated rebuilds (each call has exactly one result right after its message). ${DECISION_Q18}: the limit sentence "an empty send is refused before any provider request", reached by a resume over a chat whose every row is one the request never sends. ${DECISIONS}`,
    limits: `${SCOPE} No writer can put a row it does not write in chat.jsonl, so the driver feeds those rows, with turn 0's history after them, straight to the request build (a direct call): the history read's own filter is historyLoad.tear.test.ts's, and this law judges that the build returns and answers each call it sends once, not what else it sends for them, which no authority fixes. The rows are the ones CORRUPT_ROWS lists, each one isReadableHistoryMessage takes. Rows that all leave the request (LEAVING_ROWS: a /workflow display-only row and a budget-rejected row, which current writers write) are fed the same way, with turn 0's MCP Apps context, and the request's records are written after it as turnRequestBuilder writes them (recordRequestRows): no generated turn builds a request that no history row reaches. Over that build, the context clause reads the request's last block (its last message's last content part, whose text must be the live context's) and each rewrite of chat.jsonl its records make (none); a turn 0 without a live context gives it nothing to judge. ${NOT_GENERATED} An empty send is refused before any provider request: the build over rows that all leave the request with no MCP Apps context throws NoProviderRowsError (requireProviderRows), which this law accepts there and nowhere else, and any other throw or a returned request fails it (${DECISION_Q18}).`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkNoThrow(plan, observations),
});

const LAW_REQUEST_PREFIX_DEEP_PAYLOAD_REJECTED = defineLaw({
  id: "request-prefix-deep-payload-rejected",
  law: {
    statement:
      "For every persisted row whose tool payload nests deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH (written by an older build), the rebuild sends the rejection text in place of that payload, and nothing else changes; for every persisted row whose tool input is no object and whose result is no invalid-input error (written by an older build or a hand edit), the rebuild sends that input as `{}`, and nothing else changes; for every tool input the model streams deeper than that bound, every request sends the call's input as `{}` and its result carries the rejection text.",
    authority: `AGENTS.md: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION}: (D4) for every persisted row whose tool payload nests deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH (written by an older build), the rebuild sends the rejection text in place of that payload, and nothing else changes; L1's domain excludes such rows (Option A). ${DECISION_Q}: (Q1) a tool input Xum rejected (nested too deep) goes out as \`{}\` in-turn and on rebuild, and the oracle checks the rejection text in the result (D4 extended to inputs, Option A). MAX_TOOL_PAYLOAD_JSON_DEPTH counts the outermost container (src/constants/json.ts). A streamed input beside an untitled web search result is judged first in the next turn's rebuild: ${DECISION_1512}. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q12): a persisted row whose tool input is no object and whose result is no invalid-input error (an older build's or a hand edit's) is in this law's domain, and every rebuild sends that input as \`{}\`.`,
    limits: `${SCOPE} L7's switched wake (a wake on OpenAI Responses after an Anthropic chat's final wake) is outside its domain: its model renders one client's requests, and L7 judges what that request sends of the chat's native web searches. A call's input travels only as an object (Anthropic's tool_use \`input\` is an object, https://docs.anthropic.com/en/api/messages; the OpenAI provider stringifies it into \`arguments\`), so the request carries a rejected input as \`{}\`, the form sanitizeToolInputs gives every input that is no object: the rejection text itself is seen in a result. A nested call's payload (code_execution's nestedCalls) and a key other than input and output never reach a request (convertToModelMessages reads a part's input and output), so this law sees only that they change nothing; the transcript's rejection of them is the UI's (ToolMessage.depthRejection.test.tsx). A payload at the bound goes out as any payload does: an input as written, an output in the provider sanitizer's form (providerOutputSanitization.ts). A streamed input past the bound is judged by its result's text, not its whole content: the rest is the AI SDK's invalid-input message, which L1-L3 hold to what the turn sent. Beside an untitled web search result, no request of its turn carries it: the request after its step fails to build (${DECISION_R7}, F2 in-turn), so the next turn's rebuild is the first request judged. Not generated: a deep payload in partial.json, a deep part of another tool than bash, a streamed input at the bound or of arrays, a deep output a tool returns today (StreamManager persists the depth-bounded form the turn sent, decision 7). ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: checkDeepRow,
});

const LAW_REQUEST_PREFIX_CONTINUE_RECORD = defineLaw({
  id: "request-prefix-continue-record",
  law: {
    statement:
      "For every chat, a row carries `continueSent` exactly when a request carried a request-only `[CONTINUE]` after it, with nothing else between that row and the end of the request but request-only context blocks.",
    authority: `${DECISION_R7}: For every chat, a row carries \`continueSent\` exactly when a request carried a request-only \`[CONTINUE]\` after it, with nothing else between that row and the end of the request but request-only context blocks (the wording of D1, which ${DECISION} adopted as Option A). MuxMetadata.continueSent (src/common/types/message.ts): written before that request is sent, so a rebuild after a resume that left nothing repeats the sentinel.`,
    limits: `${SCOPE} Judged once each request's records are written, before it goes out, on the rows chat.jsonl then holds; a row the chat deletes later is not judged after that. The row a request ends with is the newest row it sends (PromptPayload.providerRequestMessages), the agent switch notes that row records go after its sentinel and a resume's new MCP Apps context block on either side of it (${Q10A}), so neither is content after it, and a request that ends with the [CONTINUE] row AgentSession persists after a complete reply ends with that row, not after it. Only a turn's first request is built from rows; its later requests append each step's response and results (L2). ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkContinueRecord(plan, observations),
});

const LAW_REQUEST_PREFIX_CONTINUE_RECORD_WRITES = defineLaw({
  id: "request-prefix-continue-record-writes",
  law: {
    statement:
      "recordRequestRows rewrites chat.jsonl at most once per request, with the `[CONTINUE]` record folded into its row write, and never for a row that already records `continueSent` unless the write records more there.",
    authority: `${DECISION_R7} (W7, round 8, Option A): on branch 7 the write law reads "recordRequestRows rewrites chat.jsonl at most once per request, with the \`[CONTINUE]\` record folded into its row write, and never for a row that already records \`continueSent\` unless the write records more there." recordSentContinue keeps the round-7 F9 sentence word for word: ${DECISION_R7} (F9, Option A): "For every request, recordSentContinue rewrites chat.jsonl at most once, and never for a row that already records \`continueSent\`." A request's records are one write (recordRequestRows): the row that records its agent switch note or MCP Apps context block also records the [CONTINUE] the request ends with after it, and recordSentContinue writes a [CONTINUE] record alone. HistoryService.updateHistory rewrites the whole of chat.jsonl (historyService.ts), so each write costs a rewrite of the chat on the request's path, and a write for a row that records its [CONTINUE] already and nothing more changes nothing.`,
    limits: `${SCOPE} Judged on the rewrites recordRequestRows makes, its own or recordSentContinue's, through the HistoryService it is given while each request's records are written, each with whether its row recorded continueSent already and whether the write changes the row in more than that, read from chat.jsonl just before the write. Reads of chat.jsonl are the record reads law's. Only a turn's first request is built from rows (L2). ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkRecordWrites(plan, observations),
});

const LAW_REQUEST_PREFIX_CONTINUE_RECORD_READS = defineLaw({
  id: "request-prefix-continue-record-reads",
  law: {
    statement:
      "A request that does not end with a partial row reads chat.jsonl for no `[CONTINUE]` record.",
    authority: `${DECISION_R7} (R, round 8, Option A): new law "A request that does not end with a partial row reads chat.jsonl for no \`[CONTINUE]\` record." Only after a partial row does a request end with addInterruptedSentinel's [CONTINUE], the one a record follows (recordSentContinue's doc), and HistoryService reads the newest row under the history lock, so any other read is work on the request's path for nothing.`,
    limits: `${SCOPE} Judged on the reads of the newest rows (HistoryService.getLastMessages) that recordRequestRows makes, its own or recordSentContinue's, through the HistoryService it is given while each request's records are written. Whether a request ends with a partial row is read from its newest row (PromptPayload.providerRequestMessages) as chat.jsonl stores it. A request that ends with a partial row may read: no law counts its reads. Only a turn's first request is built from rows (L2). ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkRecordReads(plan, observations),
});

// ---------------------------------------------------------------------------------------------
// The failed-write law: its own histories, each a chat and the turn whose record write fails.
// ---------------------------------------------------------------------------------------------

/** The turn whose record write the plan fails. */
const failingTurn = (plan: Plan) => plan.turns.find((turn) => turn.index === plan.failWrite);
const FAILED_WRITE_STATES = {
  // Its request ends with [CONTINUE] after a partial row no request recorded: it writes the record.
  "a resume whose [CONTINUE] record write fails": (plan: Plan) => {
    const turn = failingTurn(plan);
    return turn != null && resumedAfterPartialRow(plan, turn);
  },
  // Its request sends an agent switch note or a new MCP Apps context block: the newest row's one
  // write records it (and the [CONTINUE] after a partial row), and that write fails.
  "a request whose row record write fails": (plan: Plan) => {
    const turn = failingTurn(plan);
    return turn != null && recordsRow(plan, turn.index);
  },
  // The row stays without its record, so the retry's request writes it, and that write works.
  "a retry after a resume whose record write failed": (plan: Plan) => {
    const turn = failingTurn(plan);
    return (
      turn != null &&
      resumedAfterPartialRow(plan, turn) &&
      turn.end.kind === "error" &&
      turn.steps.length === 0 &&
      plan.turns[turn.index + 1]?.start === "resume"
    );
  },
};
type FailedWriteState = keyof typeof FAILED_WRITE_STATES;
const FAILED_WRITE_STATE_NAMES = Object.keys(FAILED_WRITE_STATES) as FailedWriteState[];
/** The states a failed-write plan reaches, read from the plan alone (the oracle's `reached`). */
const reachedFailedWrite = (plan: Plan): FailedWriteState[] =>
  FAILED_WRITE_STATE_NAMES.filter((state) => FAILED_WRITE_STATES[state](plan));

const failedWriteHistories = {
  arbitrary: failedWriteArb,
  runs: 4,
  fixedSeeds: [1],
  bases: 1,
  states: FAILED_WRITE_STATE_NAMES,
  constructed: [
    {
      name: "a Stop after a step, then a resume whose [CONTINUE] record write fails",
      enters: ["a resume whose [CONTINUE] record write fails"],
      build: (generated: FailedWriteHistory): FailedWriteHistory => ({
        chat: chat(generated.chat, { turns: [turn({ end: "stop", next: "resume" })] }),
        failAt: 1,
      }),
    },
    {
      name: "a Stop after a step, a resume whose record write fails and that fails before any output, then its retry",
      enters: [
        "a resume whose [CONTINUE] record write fails",
        "a retry after a resume whose record write failed",
      ],
      build: (generated: FailedWriteHistory): FailedWriteHistory => ({
        chat: chat(generated.chat, {
          turns: [
            turn({ end: "stop", next: "resume" }),
            turn({ steps: [], end: "error500", next: "resume" }),
          ],
        }),
        failAt: 1,
      }),
    },
    {
      // J1: the note goes before the send's user row, which records it.
      name: "an agent switch at a message whose row record write fails",
      enters: ["a request whose row record write fails"],
      build: (generated: FailedWriteHistory): FailedWriteHistory => ({
        chat: chat(generated.chat, { turns: [turn(), turn({ agent: "plan" })] }),
        failAt: 1,
      }),
    },
    {
      // The resume's partial row records the new block and the [CONTINUE] in one write.
      name: "a Stop after a step, then a resume that adds an MCP Apps context block, whose row record write fails",
      enters: [
        "a resume whose [CONTINUE] record write fails",
        "a request whose row record write fails",
      ],
      build: (generated: FailedWriteHistory): FailedWriteHistory => ({
        chat: chat(generated.chat, {
          appContext: true,
          turns: [turn({ end: "stop", next: "resume" }), turn({ view: "zoom4" })],
        }),
        failAt: 1,
      }),
    },
  ],
};

const LAW_REQUEST_PREFIX_FAILED_RECORD_WRITE = defineLaw({
  id: "request-prefix-failed-record-write",
  law: {
    statement:
      "For every request whose row write fails, the request still goes out and the failure is logged.",
    authority: `AGENTS.md self-healing rule: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION_R7}: For every request whose row write fails, the request still goes out and the failure is logged (Option A). ${DECISION_R7} (F7L, round 8, Option A): "the failure is logged" means exactly one warning that names the workspace and carries the write's error, and no warning when no write failed. HistoryService returns its failures (it never throws them), and recordSentContinue's and recordRequestRows's docs say a row whose write fails stays as it was.`,
    limits: `${SCOPE} The driver fails the one record write of the turn the history picks, its record row's (an agent switch note or a new MCP Apps context block, the [CONTINUE] folded in) or recordSentContinue's (the HistoryService recordRequestRows is given returns an error and writes nothing), and drives the same chat again with every write working. The law judges the request whose write failed: it goes out with the bytes the working run sends, and the warnings the log feed receives while its records are written are one that names the workspace and carries the write's error. A request whose write works logs none, in either run: a warning there reports a failure that did not happen. The requests after the failure are not compared: their rebuild reads the row without its record. ${NOT_GENERATED}`,
  },
  resolve: resolveFailedWrite,
  model: (plan) => expectedOf(plan),
  driver: replayFailedWrite,
  check: (plan, observations) => checkFailedWrite(plan, observations),
});

const LAW_REQUEST_PREFIX_SEARCH_TO_ANOTHER_CLIENT = defineLaw({
  id: "request-prefix-search-to-another-client",
  law: {
    statement: L7_RULE,
    authority: `${DECISION_R7}: (L7, Option A) "${L7_RULE}" anthropicServerToolReplay.ts clientForm: "That provider never saw the native blocks, so it gets the tool call and result Xum sent before #5887." ${DECISIONS}`,
    limits: `${SCOPE} The other client is OpenAI Responses, the driver's other wire, or Claude through OpenRouter (OpenAI Chat Completions, read as the same items by switchedBody), the route where the provider anthropicServerToolsForClient reads is the Anthropic wire and the options namespace is \`openrouter\`; the switched wake runs once, after an Anthropic chat's final wake: the rest of that request and the requests after it are no law's (L1-L3 and L6 are one client's; L4, L5 and the laws of a request's records, D1, the record writes and reads laws and the failed-write law's no-warning half, judge it too). A call's input and a result's output are compared as data, since each goes out as JSON text whose key order is the SDK's. A failed search's output is the one StreamManager stores for the transcript (observed: Xum's \`{success: false, error}\` record, its error the SDK's error object as JSON). ${NOT_GENERATED}`,
  },
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  driver: replayChat,
  check: (plan, observations) => checkSwitchedSearches(plan, observations),
});

// --- The properties ---------------------------------------------------------------------------

// The scripted failures log to a Xum root of the run's own (a temp dir), never the user's: set
// when the first chat drives, removed with the env restored after the run.
const savedXumRoot = process.env.XUM_ROOT;
let parityRoot: string | undefined;
function useParityRoot(): void {
  parityRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), "xum-parity-root-"));
  process.env.XUM_ROOT = parityRoot;
}
afterAll(() => {
  if (savedXumRoot === undefined) Reflect.deleteProperty(process.env, "XUM_ROOT");
  else process.env.XUM_ROOT = savedXumRoot;
  if (parityRoot !== undefined) fs.rmSync(parityRoot, { recursive: true, force: true });
});

const CHAT_LAWS = [
  LAW_REQUEST_PREFIX_NEXT_REQUEST_REPEATS_THE_LAST,
  LAW_REQUEST_PREFIX_STEPS_ONLY_APPEND,
  LAW_REQUEST_PREFIX_SAME_CONVERSATION,
  LAW_REQUEST_PREFIX_RELOAD_CHANGES_NOTHING,
  LAW_REQUEST_PREFIX_NO_THROW,
  LAW_REQUEST_PREFIX_DEEP_PAYLOAD_REJECTED,
  LAW_REQUEST_PREFIX_CONTINUE_RECORD,
  LAW_REQUEST_PREFIX_CONTINUE_RECORD_WRITES,
  LAW_REQUEST_PREFIX_CONTINUE_RECORD_READS,
  LAW_REQUEST_PREFIX_SEARCH_TO_ANOTHER_CLIENT,
] as const;

/** The base each construction is built on, as the oracle built them on one generated history. */
const [{ value: CHAT_BASE }] = sample(chatArb, { seed: 1, count: 1 });
const [{ value: FAILED_WRITE_BASE }] = sample(failedWriteArb, { seed: 1, count: 1 });

/**
 * A history drives real services on disk, so a failing one shrinks only this far, and a slow case
 * is no failure: the same settings as historyLoad.tear.testHarness.ts. tear's defaults fail a run
 * whose generated cases take over 2 s (TooSlow) and shrink up to 1000 trials, each one a full drive.
 */
const SHRINK = { maxShrinkTrials: 40, maxShrinkStalls: 10, slowCaseMs: null } as const;

/**
 * The oracle's reach rules: every state the histories declare is named by a constructed history,
 * and each constructed history, built on the base its property runs it on, reaches every state it
 * names. A construction that no longer reaches its state would otherwise pass while judging
 * nothing of that state.
 */
function reachViolations<H, S extends string>(
  sources: {
    states: readonly S[];
    constructed: ReadonlyArray<{ name: string; enters: readonly S[]; build: (generated: H) => H }>;
  },
  base: H,
  statesOf: (history: H) => readonly S[]
): string[] {
  const named = new Set(sources.constructed.flatMap((construction) => construction.enters));
  const unnamed = sources.states.filter((state) => !named.has(state));
  const missed = sources.constructed.flatMap((construction) => {
    const entered = new Set(statesOf(construction.build(base)));
    const missing = construction.enters.filter((state) => !entered.has(state));
    return missing.length === 0
      ? []
      : [`"${construction.name}" does not enter ${missing.join(", ")}`];
  });
  return [...unnamed.map((state) => `no constructed history names "${state}"`), ...missed];
}

test("each constructed history reaches every state it names, and every declared state is named", () => {
  expect(
    reachViolations(histories, CHAT_BASE, (history) => reached(resolveChat(history))),
    "chat histories"
  ).toEqual([]);
  expect(
    reachViolations(failedWriteHistories, FAILED_WRITE_BASE, (history) =>
      reachedFailedWrite(resolveFailedWrite(history))
    ),
    "failed-write histories"
  ).toEqual([]);
});

const chatProperty = property(chatArb, async (history) => {
  useParityRoot();
  for (const spec of CHAT_LAWS) expect(await judge(spec, history), spec.id).toBeUndefined();
});

propTest(
  "every request rebuilt from chat.jsonl starts with the bytes the last request sent, and the rebuild is the conversation the turns ran",
  { seed: 1, maxRuns: 4, timeout: 600_000, ...SHRINK },
  histories.constructed.reduce(
    (p, construction) => p.example([construction.build(CHAT_BASE)]),
    chatProperty
  )
);

const failedWriteProperty = property(failedWriteArb, async (history) => {
  useParityRoot();
  expect(
    await judge(LAW_REQUEST_PREFIX_FAILED_RECORD_WRITE, history),
    LAW_REQUEST_PREFIX_FAILED_RECORD_WRITE.id
  ).toBeUndefined();
});

propTest(
  "a resume whose [CONTINUE] record write fails sends the same request and reports one warning",
  { seed: 1, maxRuns: 4, timeout: 300_000, ...SHRINK },
  failedWriteHistories.constructed.reduce(
    (p, construction) => p.example([construction.build(FAILED_WRITE_BASE)]),
    failedWriteProperty
  )
);
