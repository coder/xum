/**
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
 * rebuild changes on purpose, each one predicate in requestPrefixParityModel.ts over an owed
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
 * The driver (requestPrefixParityDriver.ts) runs each chat as a workspace runs it: the real
 * StreamManager, the real AI SDK providers (Anthropic Messages behind Xum's wire cache wrapper,
 * OpenAI Responses) against a scripted `fetch`, a real HistoryService on a temp dir, and
 * `assemblePromptPayload` before each turn. It records every request body at `fetch`, after the
 * cache wrapper, and, once a request's records are written and before it goes out, the newest row
 * it sends, each chat.jsonl row's continueSent and agent switch notes, and each rewrite of
 * chat.jsonl the request's records made (a spy on the HistoryService recordRequestRows is given,
 * which reads the row's record just before each write): D1 reads a request's end after setting
 * aside the notes its newest row records (they go after the sentinel). The model
 * (requestPrefixParityModel.ts) renders each step's response from the plan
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
 * - `cache_control` moves to the newest blocks on every request (cacheStrategy.oracle.ts owns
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
 * Limits: the system prompt and tools sections (other code and other oracles); compaction and a
 * new context, which start cold on purpose (promptCachePrefixMonitor.ts:183); the `images`
 * option at a step boundary (Anthropic's own rule); L2's exception for a thinking-strip receipt
 * the turn writes is not generated (no generated turn changes its thinking within it). No
 * class waits for a fix. Two class 1 limits are decided as permanent limits (D2, D3), each one
 * function in requestPrefixParityModel.ts, worded about what the code does:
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

import { oracleProperty, type Observation } from "@tanstack/oracles";
import {
  CONTINUE_SENTINEL,
  QUOTED_AGENT_LABEL,
  THROWN_KINDS,
  WORKSPACE_ID,
  appContextText,
  chatArb,
  checkAppendOnly,
  checkContinueRecord,
  checkConversation,
  checkDeepRow,
  checkFailedWrite,
  checkNoThrow,
  checkPrefix,
  checkRecordReads,
  checkRecordWrites,
  checkReload,
  checkSwitchedSearches,
  CONTEXT_BUDGET_BYTES,
  contextBlockOf,
  contextRunBytes,
  expectedOf,
  failedWriteArb,
  holdsReplyRow,
  leftPartialRow,
  openDeferredSearch,
  stoppedEmpty,
  overBound,
  INTERRUPTED_TOOL_RESULT,
  NOTE_TOOLS,
  PAYLOAD_REJECTION,
  newestSentContext,
  REJECTED_INPUT_KINDS,
  resolveChat,
  resolveFailedWrite,
  sendableReply,
  recordsRow,
  resumesAfterPartialRow,
  startOrders,
  STREAMED,
  stepEntries,
  thinkingBackOnFrom,
  thinksAlone,
  trimsContext,
  utf8Bytes,
  turnToolNames,
  turnsThinkingOff,
  type ChatHistory,
  type CorruptRow,
  type DeepCallHistory,
  type DeepPayloadHistory,
  type FailedWriteHistory,
  type PlanDeepCall,
  type PlanPayload,
  type Plan,
  type PlanStep,
  type PlanRow,
  type PlanTurn,
  type RecordWrite,
  type RowRecord,
  type StepHistory,
  type TurnHistory,
} from "./requestPrefixParityModel";
import { replayChat, replayFailedWrite } from "./requestPrefixParityDriver";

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
  "Decided limit D2 (limitOpenDeferredSearch, requestPrefixParityModel.ts): a turn that ends while a deferred native web search is open (a provider error on the request after its step, or a Stop before its result) sent the open server_tool_use, which the rebuild drops, because any content after the tool results while it is open is a 400.";
/** Where a resume's new MCP Apps context block goes beside its [CONTINUE]: an allowed set. */
const Q10A = `${DECISION_R7} (Q10a, Option C): at a resume, a new MCP Apps context block may go before or after the request-only [CONTINUE] the resume adds (addInterruptedSentinel's sentinel, or AgentSession's row, which no request sent before); the oracle accepts either order (startOrders), and every later request, a retry of that resume included, owes the order the resume sent.`;
const EXCEPTIONS = `Exceptions, each one applied in requestPrefixParityModel.ts to the owed side alone so a rebuild that keeps what it excepts still fails. A request with thinking off on a model that binds thinking to its prefix replays no thinking of history (thinkingTurnedOff, a predicate over the owed entries: messagePipeline.ts's anthropicThinkingReplay picks "strip" for it, #5086; ${DECISION_Q}, Q3 a), and the request that turns it back on replays that thinking again ("adaptive" keeps every block), so its rebuild repeats the last request that ran with thinking on, not the off one, then owes what each turn added since as L3 owes it (thinkingBackOnFrom; ${DECISION_R7}, Q3a extension, round 8). It is generated as a final wake that turns thinking off after Anthropic turns that thought, or as a last turn with thinking off that the final wake turns back on, on Claude Sonnet 5.5, which binds and offers off; where a reply thinks alone, the request with thinking off drops its row or message, so the rows around it meet as after an empty reply (each keeps its blocks, decision 5) and no [CONTINUE] follows a partial row of thinking alone, neither at a resume with thinking off nor where an earlier resume sent one (thinkingOffForm; ${DECISION_R7}, F8c: a reply of which the thinking-off request sends nothing counts as an empty reply in that request; class 5 covers the rows that meet; no \`[CONTINUE]\` follows (the row is gone)). AgentSession builds every request from a 413 "request too large" until a turn completes with dropToolMedia (toolMediaRetryInput), which sends each tool attachment of the history as an omission note (toolMediaDroppedAt: extractToolMediaAsUserMessagesFromModelMessages; ${DECISION_Q}, Q3 b): the images of a tool-media row become one note after its "[Attached N ...]" text, a block of its own that a user text after them does not join (decision 5), a tool result's images one note at its end, and the user's own images stay. Every later rebuild owes the same notes for the media of the turns before the newest such turn, and the media of that turn and later ones as they went out. A request that adds an MCP Apps context block while the blocks it would send before it total more than 64 KB, counted from the newest block that trimmed, sends none of them (trimsContext, contextTrimmedAt: placeRequestContext's run; ${DECISION_R7}, context cap, Option A: ${CONTEXT_CAP_RULE} That request is a stated exception to L1 and L3; a request that adds no block, or whose earlier blocks total 64 KB or less, drops nothing). Every later rebuild owes the blocks from that one on. It is generated with context texts of half the budget (AppContextSize): two blocks of exactly 64 KB in all, which a third block keeps, or one byte more, which a third block drops; and with texts one byte past the whole budget each, so the block after any one of them drops it.`;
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
const deepPayloads = (call: PlanDeepCall): (PlanPayload | null)[] => [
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
// Calibrations: wrong answers each law must reject.
// ---------------------------------------------------------------------------------------------

type Body = Record<string, unknown>;
/** The trace with turn `index`'s request `k` edited (a copy). */
function editSent(
  trace: readonly Observation[],
  index: number,
  k: number,
  edit: (body: Body) => Body
): Observation[] {
  return trace.map((observation) =>
    observation.checkpoint === `turn ${index}: sent` && Array.isArray(observation.value)
      ? {
          ...observation,
          value: observation.value.map((body: unknown, at) =>
            at === k ? edit(JSON.parse(JSON.stringify(body)) as Body) : body
          ),
        }
      : observation
  );
}
/** Replaces every block or item of the body that `test` selects with `map`'s result. */
function replaceBlocks(
  body: Body,
  test: (block: Body) => boolean,
  map: (block: Body) => Body
): Body {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== "object" || value === null) return value;
    const record = Object.fromEntries(
      Object.entries(value as Body).map(([key, inner]) => [key, visit(inner)])
    );
    return test(record) ? map(record) : record;
  };
  return visit(body) as Body;
}
/** Drops every block or item of the body that `test` selects. */
function dropBlocks(body: Body, test: (block: Body) => boolean): Body {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value
        .filter((item) => typeof item !== "object" || item === null || !test(item as Body))
        .map(visit);
    }
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value as Body).map(([key, inner]) => [key, visit(inner)])
    );
  };
  return visit(body) as Body;
}
/** Rewrites every string field `field` of the body's blocks or items that `test` selects. */
function rewrite(
  body: Body,
  test: (block: Body) => boolean,
  field: string,
  map: (value: string) => string
): Body {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== "object" || value === null) return value;
    const record = Object.fromEntries(
      Object.entries(value as Body).map(([key, inner]) => [key, visit(inner)])
    );
    return test(record) && typeof record[field] === "string"
      ? { ...record, [field]: map(record[field]) }
      : record;
  };
  return visit(body) as Body;
}

const isBody = (value: unknown): value is Body => typeof value === "object" && value !== null;
/** A body's entries as the wire carries them, Anthropic blocks or OpenAI items, with user texts. */
function entrySlots(body: Body): { list: unknown[]; at: number; text: unknown }[] {
  const slotsOf = (list: unknown[], textOf: (item: Body) => unknown) =>
    list.flatMap((item, at) => (isBody(item) ? [{ list, at, text: textOf(item) }] : []));
  if (Array.isArray(body.messages)) {
    return body.messages.flatMap((message: unknown) =>
      isBody(message) && Array.isArray(message.content)
        ? slotsOf(message.content, (block) => (message.role === "user" ? block.text : undefined))
        : []
    );
  }
  const input: unknown[] = Array.isArray(body.input) ? body.input : [];
  return slotsOf(input, (item) => (item.role === "user" ? userItemText(item) : undefined));
}
/** The text of an OpenAI user input item's first part. */
function userItemText(item: Body): unknown {
  const parts: unknown[] = Array.isArray(item.content) ? item.content : [];
  const first = parts[0];
  return isBody(first) ? first.text : undefined;
}
/** Swaps the first user entry of text `first` with a user entry of text `second` right after it. */
function swapUserEntries(body: Body, first: string, second: string): Body {
  const slots = entrySlots(body);
  const k = slots.findIndex((slot, i) => slot.text === first && slots[i + 1]?.text === second);
  if (k >= 0) {
    const [a, b] = [slots[k], slots[k + 1]];
    [a.list[a.at], b.list[b.at]] = [b.list[b.at], a.list[a.at]];
  }
  return body;
}
/**
 * Moves the user entry of text `text` to right before the request's first reply entry, between
 * the first user row and its reply (before every row when no reply went out yet).
 */
function moveBeforeFirstReply(body: Body, text: string): Body {
  const anthropic = Array.isArray(body.messages);
  const kept = dropBlocks(body, (block) =>
    anthropic
      ? block.type === "text" && block.text === text
      : block.role === "user" && userItemText(block) === text
  );
  const list = anthropic ? kept.messages : kept.input;
  if (!Array.isArray(list)) return kept;
  const at = list.findIndex(
    (item: unknown) => isBody(item) && !["user", "system", "developer"].includes(String(item.role))
  );
  list.splice(Math.max(at, 0), 0, {
    role: "user",
    content: [{ type: anthropic ? "text" : "input_text", text }],
  });
  return kept;
}

/** Puts a user entry of text `text` before the request's first user entry. */
function insertBeforeFirstUser(body: Body, text: string): Body {
  const anthropic = Array.isArray(body.messages);
  const list = anthropic ? body.messages : body.input;
  if (!Array.isArray(list)) return body;
  const at = list.findIndex((item: unknown) => isBody(item) && item.role === "user");
  list.splice(Math.max(at, 0), 0, {
    role: "user",
    content: [{ type: anthropic ? "text" : "input_text", text }],
  });
  return body;
}

oracleProperty({
  id: "request-prefix-next-request-repeats-the-last",
  // Every law reads the whole rebuild, so each owns the same functions: the rebuild path and
  // what StreamManager persists that the rebuild reads back. The gap check's reference tree does
  // not follow `@/` imports, so each function the path reaches through one is listed here.
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/turnEngine/StepPreparation.ts#newestStepOutputStart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeAgentEnvelopeLookalikesInModelToolParts",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/reasoningProviderOptions.ts#mergeReasoningProviderOptions",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/browser/utils/messages/modelMessageTransform.ts#injectAgentTransition",
    "src/browser/utils/messages/modelMessageTransform.ts#rowsSentAfter",
    "src/browser/utils/messages/modelMessageTransform.ts#agentTransitionNote",
    "src/browser/utils/messages/modelMessageTransform.ts#filterEmptyAssistantMessages",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement:
      "For every chat and every rebuild point (next user message, resume after Stop, reload, retry after a provider error), the first request rebuilt from chat.jsonl starts with the bytes of the last request the turn sent plus that step's response (after a short fixed normalization list: cache-marker positions, Anthropic `caller: {type:\"direct\"}`, the OpenAI reference form per D12, and an OpenAI reasoning item's id on a request without server-side storage (store=false, including Codex OAuth's forced store=false)), and then adds only new content.",
    authority: `The contract texts, cited by symbol: anthropicThinkingReplay.ts, markAnthropicThinkingStrip's doc ("the next turn's rebuild sends the bytes the turn sent"); providerOutputSanitization.ts, sanitizeUnknownForProviderOutput's doc ("The next turn must repeat the exact bytes the previous turn's steps sent"); promptCachePrefix.inTurnVsRebuild.test.ts, expectNextTurnExtendsLastStep's doc ("the next turn's first request repeats the previous turn's LAST step request ... then appends"); internalToolResultFields.ts, readModelOnlyToolNotifications's doc ("the next turn must resend the tool_result bytes the in-turn step sent"); mcpModelOutput.ts, prepareMcpReplay's doc ("convert MCP and thrown-tool results the way their in-turn step did"); messagePipeline.ts, convertMessagesForProvider's preserved-thinking comment ("Removed blocks must never come back"). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} Its domain excludes a row an older build wrote with a tool payload deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH: every rebuild sends the rejection text in that payload's place, not the bytes that build sent, and L6 covers it (${DECISION}, D4). A turn's new content is its last response, a result for each call a Stop left running (the failed result INTERRUPTED_TOOL_RESULT, ${DECISION_Q}, Q3c) beside the result of each call of that step that returned before it (owed by the call it answers: no request carried it, and what a tool's result looks like is the tool's) and the row of their media, and the rows that start the next turn: its user row, or the [CONTINUE] row a resume adds (AgentSession's after a complete reply, addInterruptedSentinel's after a row StreamManager left partial), and the turn's new MCP Apps context block. Decision 10 keeps a block on the user row it first rode on, so a context the view left unchanged adds none. By L1, a block a request adds where its rows already went out (a retry of a user row, a resume after a reply, a retry of a resume) goes after the bytes the last request sent, and every later rebuild repeats it there. ${Q10A} ${Q10B} ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: checkPrefix,
  timeout: 300_000,
  calibrations: [
    {
      name: "the rebuild rewrites the recorded answer",
      law: "the next request repeats the last one",
      history: { constructed: "the recorded Anthropic response" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          rewrite(
            body,
            (block) => block.type === "text",
            "text",
            (text) => (text === "done" ? "done." : text)
          )
        ),
    },
    {
      name: "the turn after a switch rewrites its agent note",
      law: "the next request repeats the last one",
      history: { constructed: "plan, exec, then plan again" },
      corrupt: (trace) =>
        editSent(trace, 3, 0, (body) =>
          rewrite(
            body,
            (block) => typeof block.text === "string",
            "text",
            (text) => text.replace("Agent switched from exec to plan", "Agent changed to plan")
          )
        ),
    },
    {
      // A retry that ignores the drop: the MCP image of turn 0 goes out again.
      name: "the retry after a 413 sends an older tool result's image again",
      law: "the next request repeats the last one",
      history: { constructed: "tool media, then a 413 and its retry, on Anthropic" },
      corrupt: (trace) => {
        const sent = trace.find((observation) => observation.checkpoint === "turn 1: sent");
        const failed = (Array.isArray(sent?.value) ? sent.value.at(-1) : null) as Body | null;
        const result = (block: Body) =>
          block.type === "tool_result" && block.tool_use_id === "t0s0c1";
        let image: unknown = null;
        replaceBlocks(failed ?? {}, result, (block) => {
          image = block.content;
          return block;
        });
        return editSent(trace, 2, 0, (body) =>
          replaceBlocks(body, result, (block) => ({ ...block, content: image }))
        );
      },
    },
    {
      // What the rebuild sent before the fix: ignoreIncompleteToolCalls dropped the running calls.
      name: "the rebuild after a Stop while calls ran drops those calls",
      law: "the next request repeats the last one",
      history: {
        constructed:
          "a Stop while an MCP call and an attachment run after a step, then resume, on Anthropic",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          dropBlocks(body, (block) =>
            [block.id, block.tool_use_id].some((id) => id === "t0s1c0" || id === "t0s1c1")
          )
        ),
    },
    {
      // What the rebuild sends at thinking off on a model that does not bind: the blocks stay.
      name: "the rebuild with thinking off keeps the thinking earlier requests sent",
      law: "the next request repeats the last one",
      history: { constructed: "signed and redacted thinking, then a final wake with thinking off" },
      corrupt: (trace) => {
        const sent = trace.find((observation) => observation.checkpoint === "turn 0: sent");
        const last = (Array.isArray(sent?.value) ? sent.value.at(-1) : null) as Body | null;
        const kept = Array.isArray(last?.messages) ? (last.messages as unknown[]) : [];
        return editSent(trace, 1, 0, (body) => ({
          ...body,
          messages: [...kept, ...(body.messages as unknown[]).slice(kept.length)],
        }));
      },
    },
    {
      // What the turn sent for an untitled result before D3 widened: the null the API returned.
      name: "a request sends a web search result with a null title",
      law: "the next request repeats the last one",
      difference: "sends a web search result the API rejects",
      history: { constructed: "a native web search" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "web_search_result",
            (block) => ({ ...block, title: null })
          )
        ),
    },
    {
      // The client form with the results as streamed: the ciphertext main never sends.
      name: "the retry after an untitled web search result keeps its ciphertext",
      law: "the next request repeats the last one",
      history: { constructed: "an untitled web search result, then retry" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "tool_result" && block.tool_use_id === "srvtoolu_t0s0",
            (block) => ({
              ...block,
              content: JSON.stringify(
                (JSON.parse(String(block.content)) as Body[]).map((result) => ({
                  ...result,
                  encryptedContent: "enc-page",
                }))
              ),
            })
          )
        ),
    },
    {
      name: "the turn after a switch turn that left no reply row drops that turn's note",
      law: "the next request repeats the last one",
      history: { constructed: "exec answers, a plan turn fails before any output, then exec" },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          rewrite(
            body,
            (block) => typeof block.text === "string",
            "text",
            (text) => text.replace(/\[Agent switched from exec to plan\.[^\]]*\]\n?/, "")
          )
        ),
    },
    {
      // Neither order of the resume's allowed set (startOrders): rows that went out move.
      name: "a resume sends its new MCP Apps context block between two history rows",
      law: "the next request repeats the last one",
      history: { constructed: "a changed MCP Apps context at a resume after Stop" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) => moveBeforeFirstReply(body, appContextText(4))),
    },
    {
      // The resume sent its [CONTINUE] and then its block; the retry sends the other order.
      name: "the retry of a resume sends its [CONTINUE] and MCP Apps context block in the other order",
      law: "the next request repeats the last one",
      history: { constructed: "a changed MCP Apps context at each resume and retry after Stop" },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          swapUserEntries(body, CONTINUE_SENTINEL, appContextText(4))
        ),
    },
    {
      // What the request past the budget sent before the cap: turn 0's block, still first.
      name: "the request past the MCP Apps context budget keeps the blocks before its new one",
      law: "the next request repeats the last one",
      history: { constructed: "an MCP Apps context past the budget" },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          insertBeforeFirstUser(body, appContextText(3, "overBudget"))
        ),
    },
    {
      // A cap that waits for two blocks before it trims keeps the one block past the budget.
      name: "the request after one block past the MCP Apps context budget keeps that block",
      law: "the next request repeats the last one",
      history: { constructed: "an MCP Apps context past the budget after one block" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          insertBeforeFirstUser(body, appContextText(3, "aloneOverBudget"))
        ),
    },
    {
      // Decision 12 reads a reference as the item it names, not as any item.
      name: "a reference names an item the turn did not stream",
      law: "the next request repeats the last one",
      history: { constructed: "OpenAI reasoning and text before a call" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          rewrite(
            body,
            (item) => item.type === "item_reference",
            "id",
            (id) => `${id}_stale`
          )
        ),
    },
    {
      // The off turn's bytes, which the rebuild that turns thinking back on does not repeat.
      name: "the rebuild that turns thinking back on leaves the thinking out",
      law: "the next request repeats the last one",
      history: {
        constructed:
          "signed and redacted thinking, a turn with thinking off, then thinking back on",
      },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          dropBlocks(
            body,
            (block) => block.type === "thinking" || block.type === "redacted_thinking"
          )
        ),
    },
    {
      // thinkingTurnedOff is Anthropic's: an OpenAI rebuild keeps every reasoning item.
      name: "the OpenAI rebuild with thinking off drops the reasoning items",
      law: "the next request repeats the last one",
      history: { constructed: "OpenAI reasoning, then a final wake with thinking off" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) => dropBlocks(body, (block) => block.type === "reasoning")),
    },
    {
      // The store=false normalization reads the id alone: the content next to it still counts.
      name: "the rebuild without server-side storage keeps the id but changes the reasoning next to it",
      law: "the next request repeats the last one",
      history: {
        constructed: "OpenAI reasoning steps without server-side storage, then a message",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "reasoning",
            (block) => ({
              ...block,
              id: "rs_kept",
              encrypted_content: `${String(block.encrypted_content)}-changed`,
            })
          )
        ),
    },
    {
      name: "the rebuild drops the calls of a tool that left the tool set",
      law: "the next request repeats the last one",
      history: { constructed: "calls whose tools leave the tool set, on Anthropic" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          dropBlocks(body, (block) => [block.id, block.tool_use_id].includes("t0s0c0"))
        ),
    },
  ],
});

oracleProperty({
  id: "request-prefix-steps-only-append",
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/turnEngine/StepPreparation.ts#newestStepOutputStart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeAgentEnvelopeLookalikesInModelToolParts",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/reasoningProviderOptions.ts#mergeReasoningProviderOptions",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/browser/utils/messages/modelMessageTransform.ts#injectAgentTransition",
    "src/browser/utils/messages/modelMessageTransform.ts#rowsSentAfter",
    "src/browser/utils/messages/modelMessageTransform.ts#agentTransitionNote",
    "src/browser/utils/messages/modelMessageTransform.ts#filterEmptyAssistantMessages",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement:
      "For every turn, each in-turn request starts with the previous step's request plus that step's response and results, except at a thinking-strip receipt the turn wrote (moves forward only).",
    authority: `promptCachePrefixMonitor.ts:4-6; promptCachePrefix.inTurnVsRebuild.test.ts:812, :873. The AI SDK sends a failed request again on a retryable status (maxRetries 2), so a 500 or 529 sends the same bytes three times and a 400 once (observed). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} A result is judged whole where a decision states its bytes (a thrown error's \`Error: boom\`, ${DECISION}, decision 2), and otherwise by what it answers (its kind and call id) and whether it is the AI SDK's tool error (a call whose tool threw or whose input Xum rejected); its content is the tool's, and L3 holds the rebuild to it. ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: checkAppendOnly,
  timeout: 300_000,
  calibrations: [
    {
      name: "a step's request rewrites the call the step before it made",
      law: "a turn's steps only append",
      history: { constructed: "a Stop after a step, then a message" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          rewrite(
            body,
            (block) => block.type === "tool_use" || block.type === "function_call",
            "name",
            (name) => `${name}_renamed`
          )
        ),
    },
    {
      // Decision 2 states the thrown error's bytes, so L2 owes that result whole.
      name: "a step's request sends a thrown call's error with other text",
      law: "a turn's steps only append",
      history: { constructed: "a tool that throws, on Anthropic" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          rewrite(
            body,
            (block) => block.type === "tool_result" && block.is_error === true,
            "content",
            (content) => content.replace("boom", "bam")
          )
        ),
    },
    {
      name: "a step's request sends a rejected input's result as no error",
      law: "a turn's steps only append",
      history: { constructed: "a streamed tool input over the bound, on Anthropic" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "tool_result" && block.tool_use_id === "t0s0c0",
            (block) =>
              Object.fromEntries(Object.entries(block).filter(([key]) => key !== "is_error"))
          )
        ),
    },
    {
      // What the turn would send if it went on: the next step, with the result as returned.
      name: "the step after an untitled web search result goes out",
      law: "a turn's steps only append",
      difference: "sends a web search result the API rejects",
      history: { constructed: "an untitled web search result, then retry" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "turn 0: sent" || !Array.isArray(observation.value))
            return observation;
          const [first] = observation.value as Body[];
          const next = {
            ...first,
            messages: [
              ...(first.messages as unknown[]),
              {
                role: "assistant",
                content: [
                  {
                    type: "web_search_tool_result",
                    tool_use_id: "srvtoolu_t0s0",
                    content: [
                      { type: "web_search_result", url: "https://example.com", title: null },
                    ],
                  },
                ],
              },
            ],
          };
          return { ...observation, value: [first, next] };
        }),
    },
  ],
});

oracleProperty({
  id: "request-prefix-same-conversation",
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/turnEngine/StepPreparation.ts#newestStepOutputStart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeAgentEnvelopeLookalikesInModelToolParts",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/reasoningProviderOptions.ts#mergeReasoningProviderOptions",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/browser/utils/messages/modelMessageTransform.ts#injectAgentTransition",
    "src/browser/utils/messages/modelMessageTransform.ts#rowsSentAfter",
    "src/browser/utils/messages/modelMessageTransform.ts#agentTransitionNote",
    "src/browser/utils/messages/modelMessageTransform.ts#filterEmptyAssistantMessages",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement:
      "For every rebuild, each step the turn ran is one assistant message with its text, thinking and calls in the order produced; each call has exactly one result right after its message, with the same content and the same error flag the turn sent (a call a Stop left running: a failed result that says it was interrupted); no turn vanishes; two user rows stay two (on Anthropic separate blocks, see D5; on OpenAI separate input items, see F4); an OpenAI reasoning item's id on a request without server-side storage (store=false, including Codex OAuth's forced store=false) is not compared.",
    authority: `The provider documents that tool results answer the calls of the message right before them, and thinking blocks go back unmodified (Anthropic tool use and extended thinking pages). ${DECISIONS}`,
    limits: `${SCOPE} ${ONE_CLIENT} ${CLASS_LIMITS} A result's content is the one the turn sent, read from the turn's requests; the model does not say what a tool's result looks like. A call of the step a Stop came during that returned before it (a step's calls run one at a time, withSequentialExecution) has a result no request carried, so it is judged by the call it answers here, and its bytes by L1 on every later rebuild. A call a Stop left running has no result any request sent: the model owes INTERRUPTED_TOOL_RESULT in the form the AI SDK writes a tool's error text (Anthropic: the text with \`is_error: true\`; OpenAI: \`{"error": text}\` as the output; observed in @ai-sdk/anthropic and @ai-sdk/openai and in the request bodies here; ${DECISION_Q}, Q3c). ${Q10A} ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: checkConversation,
  timeout: 300_000,
  calibrations: [
    {
      // The store=false normalization reads the id alone: the thinking still goes back as sent.
      name: "the rebuild without server-side storage changes a reasoning item's encrypted content",
      law: "the model sees the same conversation",
      history: {
        constructed: "OpenAI without server-side storage: a Stop after reasoning, then resume",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          rewrite(
            body,
            (block) => block.type === "reasoning",
            "encrypted_content",
            (content) => `${content}-changed`
          )
        ),
    },
    {
      name: "the rebuild replays a result with other content",
      law: "the model sees the same conversation",
      history: { constructed: "a Stop after a step, then a message" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          rewrite(
            body,
            (block) => block.type === "tool_result" || block.type === "function_call_output",
            body.messages === undefined ? "output" : "content",
            (content) => content.replace("hi", "bye")
          )
        ),
    },
    {
      name: "the rebuild answers a call a Stop left running as a success",
      law: "the model sees the same conversation",
      history: { constructed: "a Stop while the only step's calls run, then a message, on OpenAI" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "function_call_output" && block.call_id === "t0s0c1",
            (block) => ({ ...block, output: JSON.stringify({ success: true, output: "hi" }) })
          )
        ),
    },
    {
      // The MCP Apps context leaves both sides (class 10's limit); the row's image does not.
      name: "the rebuild drops the image of a row the MCP Apps context went out before",
      law: "the model sees the same conversation",
      history: {
        constructed: "MCP Apps context before user rows of an image alone, on Anthropic",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) => {
          let first = true;
          return dropBlocks(body, (block) => {
            const drop = first && block.type === "image";
            if (drop) first = false;
            return drop;
          });
        }),
    },
    {
      name: "the rebuild answers a call that returned before a Stop as interrupted",
      law: "the model sees the same conversation",
      history: {
        constructed: "a Stop during a step's second call after its first returned, on Anthropic",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          replaceBlocks(
            body,
            (block) => block.type === "tool_result" && block.tool_use_id === "t0s0c0",
            (block) => ({ ...block, content: INTERRUPTED_TOOL_RESULT, is_error: true })
          )
        ),
    },
    {
      // Neither order of the resume's allowed set (startOrders): rows that went out move.
      name: "the rebuild puts a resume's new MCP Apps context block between two history rows",
      law: "the model sees the same conversation",
      history: { constructed: "a changed MCP Apps context at a resume after Stop" },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) => moveBeforeFirstReply(body, appContextText(4))),
    },
    {
      // The order the resume sent binds every later rebuild: the retry may not take the other.
      name: "the rebuild at a resume's retry takes the other order of its [CONTINUE] and block",
      law: "the model sees the same conversation",
      history: { constructed: "a changed MCP Apps context at each resume and retry after Stop" },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          swapUserEntries(body, CONTINUE_SENTINEL, appContextText(4))
        ),
    },
  ],
});

oracleProperty({
  id: "request-prefix-reload-changes-nothing",
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/turnEngine/StepPreparation.ts#newestStepOutputStart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeAgentEnvelopeLookalikesInModelToolParts",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/reasoningProviderOptions.ts#mergeReasoningProviderOptions",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/browser/utils/messages/modelMessageTransform.ts#injectAgentTransition",
    "src/browser/utils/messages/modelMessageTransform.ts#rowsSentAfter",
    "src/browser/utils/messages/modelMessageTransform.ts#agentTransitionNote",
    "src/browser/utils/messages/modelMessageTransform.ts#filterEmptyAssistantMessages",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement:
      "Rebuilding in the live process and with a fresh HistoryService give the same bytes.",
    authority: `AGENTS.md: a restart must not change what a workspace sends (self-healing reads at load time). ${DECISIONS}`,
    limits: `${SCOPE} The two rebuilds share one Config and one process; a restart with other settings is not generated. ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkReload(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      name: "a reload loses the last row",
      law: "a reload changes nothing",
      history: { constructed: "two answered turns" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "turn 1: reload" && Array.isArray(observation.value)
            ? { ...observation, value: observation.value.slice(0, -1) }
            : observation
        ),
    },
  ],
});

oracleProperty({
  id: "request-prefix-no-throw",
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/turnEngine/StepPreparation.ts#newestStepOutputStart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeAgentEnvelopeLookalikesInModelToolParts",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/reasoningProviderOptions.ts#mergeReasoningProviderOptions",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/browser/utils/messages/modelMessageTransform.ts#injectAgentTransition",
    "src/browser/utils/messages/modelMessageTransform.ts#rowsSentAfter",
    "src/browser/utils/messages/modelMessageTransform.ts#agentTransitionNote",
    "src/browser/utils/messages/modelMessageTransform.ts#filterEmptyAssistantMessages",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement: `For every history StreamManager can write (partial rows from Stop / provider error included), and every history holding rows no current writer writes (corrupt rows, rows without metadata), building the request does not throw; over those rows, each tool call of the request it builds has exactly one result, in the message right after the call's own (modelMessageTransform.oracle.ts's "tool calls answered in place", held over Q2's rows). ${CONTEXT_ALONE_RULE}`,
    authority: `AGENTS.md: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION_Q}: (Q2) L5 covers corrupt rows and rows without metadata that no current writer writes; the oracle feeds such rows directly (Option A). ${DECISION_R7}: (decision 10, a new clause, Option A) "${CONTEXT_ALONE_RULE}" One result per call is modelMessageTransform.oracle.ts's law "tool calls answered in place" (every tool_use is answered in the next message, for every history, well-formed or corrupt), held here over Q2's rows, which that oracle does not generate; L3 says the same of the generated rebuilds (each call has exactly one result right after its message). ${DECISION_Q18}: the limit sentence "an empty send is refused before any provider request", reached by a resume over a chat whose every row is one the request never sends. ${DECISIONS}`,
    limits: `${SCOPE} No writer can put a row it does not write in chat.jsonl, so the driver feeds those rows, with turn 0's history after them, straight to the request build (a direct call): the history read's own filter is historyLoad.oracle.ts's, and this law judges that the build returns and answers each call it sends once, not what else it sends for them, which no authority fixes. The rows are the ones CORRUPT_ROWS lists, each one isReadableHistoryMessage takes. Rows that all leave the request (LEAVING_ROWS: a /workflow display-only row and a budget-rejected row, which current writers write) are fed the same way, with turn 0's MCP Apps context, and the request's records are written after it as turnRequestBuilder writes them (recordRequestRows): no generated turn builds a request that no history row reaches. Over that build, the context clause reads the request's last block (its last message's last content part, whose text must be the live context's) and each rewrite of chat.jsonl its records make (none); a turn 0 without a live context gives it nothing to judge. ${NOT_GENERATED} An empty send is refused before any provider request: the build over rows that all leave the request with no MCP Apps context throws NoProviderRowsError (requireProviderRows), which this law accepts there and nowhere else, and any other throw or a returned request fails it (${DECISION_Q18}).`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkNoThrow(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      name: "the second turn's build throws",
      law: "no throw",
      history: { constructed: "two answered turns" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "turn 1: rebuild"
            ? { checkpoint: "turn 1: build threw", value: "Error: planted" }
            : observation
        ),
    },
    {
      name: "the direct build over rows without metadata throws",
      law: "no throw",
      history: { constructed: "a direct build over rows without metadata" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "direct: rebuild"
            ? { checkpoint: "direct: build threw", value: "TypeError: planted" }
            : observation
        ),
    },
    {
      name: "the build over rows that all leave the request throws",
      law: "no throw",
      history: {
        constructed:
          "a direct build with a live MCP Apps context over rows that all leave the request",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "leaving: rebuild"
            ? { checkpoint: "leaving: build threw", value: "TypeError: planted" }
            : observation
        ),
    },
    {
      // What the build over no row threw before requireProviderRows (requestAgentTransition's
      // `rows.at(-1).id` without its `?.`): a refusal by another error is no refusal.
      name: "the build over no row throws another error",
      law: "no throw",
      difference: "threw another error than the refusal",
      history: {
        constructed:
          "a resume build over rows that all leave the request, with no MCP Apps context",
      },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "leaving: build threw"
            ? {
                checkpoint: "leaving: build threw",
                value: "TypeError: Cannot read properties of undefined (reading 'id')",
              }
            : observation
        ),
    },
    {
      // What main built before requireProviderRows: a request of no message, which goes out.
      name: "the build over no row returns a request of no message",
      law: "no throw",
      difference: "built a request with no message",
      history: {
        constructed:
          "a resume build over rows that all leave the request, with no MCP Apps context",
      },
      corrupt: (trace) => [
        ...trace.filter((observation) => observation.checkpoint !== "leaving: build threw"),
        { checkpoint: "leaving: rebuild", value: [] },
        { checkpoint: "leaving: record writes", value: [] },
      ],
    },
    {
      // What the build sends when placeRequestContext drops the block with no row to ride on.
      name: "the request no row reaches leaves out the live MCP Apps context",
      law: "a context no row reaches goes last",
      difference: "is not the request's last block",
      history: {
        constructed:
          "a direct build with a live MCP Apps context over rows that all leave the request",
      },
      corrupt: (trace) =>
        editValue(trace, "leaving: rebuild", (messages) => (messages as unknown[]).slice(0, -1)),
    },
    {
      name: "the request no row reaches records its context on a row",
      law: "a context no row reaches goes last",
      difference: "rewrote 1 row",
      history: {
        constructed:
          "a direct build with a live MCP Apps context over rows that all leave the request",
      },
      corrupt: (trace) =>
        editValue(trace, "leaving: record writes", () => [
          { id: "leaving-0", recorded: false, adds: true },
        ]),
    },
    {
      // The request the build sends if no stage drops the redacted call: the AI SDK's
      // convertToModelMessages without ignoreIncompleteToolCalls makes it a tool call with no
      // result (observed), as each later stage that kept it would send it.
      name: "the direct build sends the redacted call with no result",
      law: "one result per call",
      difference: "call corrupt-r0 has 0 results",
      history: { constructed: "a direct build over a tool part with its output redacted" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "direct: tool blocks" && Array.isArray(observation.value)
            ? {
                ...observation,
                value: (observation.value as string[][]).map((blocks) =>
                  blocks.includes("call corrupt-r1") ? ["call corrupt-r0", ...blocks] : blocks
                ),
              }
            : observation
        ),
    },
  ],
});

/** Turn 0's first request with the deep-row result of `callId` rewritten by `content`. */
const deepResultSent = (
  trace: readonly Observation[],
  callId: string,
  content: (sent: string) => string
) =>
  editSent(trace, 0, 0, (body) =>
    rewrite(
      body,
      (block) =>
        (block.type === "tool_result" && block.tool_use_id === callId) ||
        (block.type === "function_call_output" && block.call_id === callId),
      body.messages === undefined ? "output" : "content",
      content
    )
  );

oracleProperty({
  id: "request-prefix-deep-payload-rejected",
  owns: [
    "src/node/services/messagePipeline.ts#convertMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#prepareProviderRequestMessages",
    "src/node/services/turnContextAssembler.ts#buildRequestMessages",
    "src/node/services/turnContextAssembler.ts#placeRequestContext",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/services/mcpModelOutput.ts#createReplayTool",
    "src/node/services/mcpModelOutput.ts#inTurnReplay",
    "src/node/services/mcpModelOutput.ts#replayMcpModelOutput",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#StepApply.storeCompletion",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/StepApply.ts#persistableToolOutput",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#sdkToolErrorText",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/StepApply.ts#foldView",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearch",
    "src/node/utils/messages/anthropicServerToolReplay.ts#isReplayableWebSearchError",
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/anthropicServerToolReplay.ts#splitDeferredResults",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
    "src/node/utils/messages/extractToolMediaAsUserMessagesFromModelMessages.ts#holdsDeferredProviderToolCall",
    "src/browser/utils/messages/modelMessageTransform.ts#callsAwaitingResults",
    "src/browser/utils/messages/applyToolOutputRedaction.ts#redactToolOutputsForModel",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/node/services/toolInputDepthGuardMiddleware.ts#rejectDeepToolCallInput",
  ],
  law: {
    statement:
      "For every persisted row whose tool payload nests deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH (written by an older build), the rebuild sends the rejection text in place of that payload, and nothing else changes; for every persisted row whose tool input is no object and whose result is no invalid-input error (written by an older build or a hand edit), the rebuild sends that input as `{}`, and nothing else changes; for every tool input the model streams deeper than that bound, every request sends the call's input as `{}` and its result carries the rejection text.",
    authority: `AGENTS.md: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION}: (D4) for every persisted row whose tool payload nests deeper than MAX_TOOL_PAYLOAD_JSON_DEPTH (written by an older build), the rebuild sends the rejection text in place of that payload, and nothing else changes; L1's domain excludes such rows (Option A). ${DECISION_Q}: (Q1) a tool input Xum rejected (nested too deep) goes out as \`{}\` in-turn and on rebuild, and the oracle checks the rejection text in the result (D4 extended to inputs, Option A). MAX_TOOL_PAYLOAD_JSON_DEPTH counts the outermost container (src/constants/json.ts). A streamed input beside an untitled web search result is judged first in the next turn's rebuild: ${DECISION_1512}. Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q12): a persisted row whose tool input is no object and whose result is no invalid-input error (an older build's or a hand edit's) is in this law's domain, and every rebuild sends that input as \`{}\`.`,
    limits: `${SCOPE} L7's switched wake (a wake on OpenAI Responses after an Anthropic chat's final wake) is outside its domain: its model renders one client's requests, and L7 judges what that request sends of the chat's native web searches. A call's input travels only as an object (Anthropic's tool_use \`input\` is an object, https://docs.anthropic.com/en/api/messages; the OpenAI provider stringifies it into \`arguments\`), so the request carries a rejected input as \`{}\`, the form sanitizeToolInputs gives every input that is no object: the rejection text itself is seen in a result. A nested call's payload (code_execution's nestedCalls) and a key other than input and output never reach a request (convertToModelMessages reads a part's input and output), so this law sees only that they change nothing; the transcript's rejection of them is the UI's (ToolMessage.depthRejection.test.tsx). A payload at the bound goes out as any payload does: an input as written, an output in the provider sanitizer's form (providerOutputSanitization.ts). A streamed input past the bound is judged by its result's text, not its whole content: the rest is the AI SDK's invalid-input message, which L1-L3 hold to what the turn sent. Beside an untitled web search result, no request of its turn carries it: the request after its step fails to build (${DECISION_R7}, F2 in-turn), so the next turn's rebuild is the first request judged. Not generated: a deep payload in partial.json, a deep part of another tool than bash, a streamed input at the bound or of arrays, a deep output a tool returns today (StreamManager persists the depth-bounded form the turn sent, decision 7). ${EXCEPTIONS} ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: checkDeepRow,
  timeout: 300_000,
  calibrations: [
    {
      // A bound one container short: the payload at MAX_TOOL_PAYLOAD_JSON_DEPTH rejected too.
      name: "a build that rejects a result at the bound",
      law: "an over-deep payload becomes the rejection text",
      history: { constructed: "an older build's output at the bound" },
      corrupt: (trace) => deepResultSent(trace, "deep0", () => PAYLOAD_REJECTION),
    },
    {
      // No bound at the read: the provider sanitizer's form of the deep output goes out.
      name: "a build that sends an over-deep result in its provider form",
      law: "an over-deep payload becomes the rejection text",
      history: { constructed: "an older build's output over the bound, on Anthropic" },
      corrupt: (trace) =>
        deepResultSent(trace, "deep0", () => '{"deep":"[redacted deeply nested provider output]"}'),
    },
    {
      // The message's rebuild is the only request that carries the call: its step's next request
      // fails to build.
      name: "a rebuild that answers a rejected input beside an untitled search without the rejection text",
      law: "an over-deep payload becomes the rejection text",
      history: {
        constructed:
          "a streamed tool input over the bound beside an untitled web search result, then a message",
      },
      corrupt: (trace) =>
        editSent(trace, 1, 0, (body) =>
          rewrite(
            body,
            (block) => block.type === "tool_result" && block.tool_use_id === "t0s0c0",
            "content",
            (content) => content.replace(PAYLOAD_REJECTION, "invalid JSON")
          )
        ),
    },
    {
      // The SDK's invalid-input error about another text than the rejection: the call still never runs.
      name: "a build that answers a rejected streamed input without the rejection text",
      law: "an over-deep payload becomes the rejection text",
      history: { constructed: "a streamed tool input over the bound, on Anthropic" },
      corrupt: (trace) =>
        editSent(trace, 0, 1, (body) =>
          rewrite(
            body,
            (block) => block.type === "tool_result" && block.tool_use_id === "t0s0c0",
            "content",
            (content) => content.replace(PAYLOAD_REJECTION, "invalid JSON")
          )
        ),
    },
  ],
});

/**
 * The trace with each `turn N: rows` row rewritten by `edit`, which also gets the rows the
 * requests so far ended with (a copy).
 */
function editRows(
  trace: readonly Observation[],
  edit: (row: RowRecord, ended: ReadonlySet<unknown>) => RowRecord
): Observation[] {
  const ended = new Set<unknown>();
  return trace.map((observation) => {
    if (observation.checkpoint.endsWith(": request ends after")) ended.add(observation.value);
    if (!observation.checkpoint.endsWith(": rows") || !Array.isArray(observation.value)) {
      return observation;
    }
    return {
      ...observation,
      value: (observation.value as RowRecord[]).map((row) => edit(row, ended)),
    };
  });
}

oracleProperty({
  id: "request-prefix-continue-record",
  // The record's writers, and the sentinel pass whose [CONTINUE] they record.
  owns: [
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/browser/utils/messages/modelMessageTransform.ts#isPartialAssistant",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
  ],
  law: {
    statement:
      "For every chat, a row carries `continueSent` exactly when a request carried a request-only `[CONTINUE]` after it, with nothing else between that row and the end of the request but request-only context blocks.",
    authority: `${DECISION_R7}: For every chat, a row carries \`continueSent\` exactly when a request carried a request-only \`[CONTINUE]\` after it, with nothing else between that row and the end of the request but request-only context blocks (the wording of D1, which ${DECISION} adopted as Option A). MuxMetadata.continueSent (src/common/types/message.ts): written before that request is sent, so a rebuild after a resume that left nothing repeats the sentinel.`,
    limits: `${SCOPE} Judged once each request's records are written, before it goes out, on the rows chat.jsonl then holds; a row the chat deletes later is not judged after that. The row a request ends with is the newest row it sends (PromptPayload.providerRequestMessages), the agent switch notes that row records go after its sentinel and a resume's new MCP Apps context block on either side of it (${Q10A}), so neither is content after it, and a request that ends with the [CONTINUE] row AgentSession persists after a complete reply ends with that row, not after it. Only a turn's first request is built from rows; its later requests append each step's response and results (L2). ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkContinueRecord(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      // The D1 calibration: the record goes on each request's newest row, [CONTINUE] or not.
      name: "every request's newest row records a [CONTINUE]",
      law: "a row records the [CONTINUE] a request sent after it",
      history: { constructed: "a Stop after a step, then resume" },
      corrupt: (trace) =>
        editRows(trace, (row, ended) => (ended.has(row.id) ? { ...row, continueSent: true } : row)),
    },
    {
      name: "the partial row a resume continued records nothing",
      law: "a row records the [CONTINUE] a request sent after it",
      history: { constructed: "a Stop after a step, then resume" },
      corrupt: (trace) => editRows(trace, (row) => ({ ...row, continueSent: false })),
    },
    {
      name: "AgentSession's [CONTINUE] row records a [CONTINUE]",
      law: "a row records the [CONTINUE] a request sent after it",
      history: { constructed: "an MCP Apps context at a resume after an answer" },
      corrupt: (trace) =>
        editRows(trace, (row) => (row.continueRow ? { ...row, continueSent: true } : row)),
    },
  ],
});

/** The trace with each `turn N: record writes` list rewritten by `edit` (a copy). */
function editWrites(
  trace: readonly Observation[],
  edit: (writes: RecordWrite[]) => RecordWrite[]
): Observation[] {
  return trace.map((observation) =>
    observation.checkpoint.endsWith(": record writes") && Array.isArray(observation.value)
      ? { ...observation, value: edit(observation.value as RecordWrite[]) }
      : observation
  );
}

oracleProperty({
  id: "request-prefix-continue-record-writes",
  // The records' writers: their rewrites of chat.jsonl are what this law counts.
  owns: [
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
  ],
  law: {
    statement:
      "recordRequestRows rewrites chat.jsonl at most once per request, with the `[CONTINUE]` record folded into its row write, and never for a row that already records `continueSent` unless the write records more there.",
    authority: `${DECISION_R7} (W7, round 8, Option A): on branch 7 the write law reads "recordRequestRows rewrites chat.jsonl at most once per request, with the \`[CONTINUE]\` record folded into its row write, and never for a row that already records \`continueSent\` unless the write records more there." recordSentContinue keeps the round-7 F9 sentence word for word: ${DECISION_R7} (F9, Option A): "For every request, recordSentContinue rewrites chat.jsonl at most once, and never for a row that already records \`continueSent\`." A request's records are one write (recordRequestRows): the row that records its agent switch note or MCP Apps context block also records the [CONTINUE] the request ends with after it, and recordSentContinue writes a [CONTINUE] record alone. HistoryService.updateHistory rewrites the whole of chat.jsonl (historyService.ts), so each write costs a rewrite of the chat on the request's path, and a write for a row that records its [CONTINUE] already and nothing more changes nothing.`,
    limits: `${SCOPE} Judged on the rewrites recordRequestRows makes, its own or recordSentContinue's, through the HistoryService it is given while each request's records are written, each with whether its row recorded continueSent already and whether the write changes the row in more than that, read from chat.jsonl just before the write. Reads of chat.jsonl are the record reads law's. Only a turn's first request is built from rows (L2). ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkRecordWrites(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      name: "the resume rewrites its row twice",
      law: "a request writes its [CONTINUE] record once at most",
      difference: "2 times",
      history: { constructed: "a Stop after a step, then resume" },
      corrupt: (trace) => editWrites(trace, (writes) => [...writes, ...writes]),
    },
    {
      name: "the resume rewrites a row that records its [CONTINUE] already",
      law: "a request writes its [CONTINUE] record once at most",
      difference: "records its [CONTINUE] already",
      history: { constructed: "a Stop after a step, then resume" },
      corrupt: (trace) =>
        editWrites(trace, (writes) => writes.map((write) => ({ ...write, recorded: true }))),
    },
    {
      // The retry's write records its new block on the row its resume recorded: it may come.
      name: "the retry's write records nothing more on the row its resume recorded",
      law: "a request writes its [CONTINUE] record once at most",
      difference: "records its [CONTINUE] already",
      history: { constructed: "an MCP Apps context at a retry of a resume after Stop" },
      corrupt: (trace) =>
        editWrites(trace, (writes) => writes.map((write) => ({ ...write, adds: false }))),
    },
  ],
});

oracleProperty({
  id: "request-prefix-continue-record-reads",
  // The records' readers: recordSentContinue reads the newest row, through recordRequestRows.
  owns: [
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
  ],
  law: {
    statement:
      "A request that does not end with a partial row reads chat.jsonl for no `[CONTINUE]` record.",
    authority: `${DECISION_R7} (R, round 8, Option A): new law "A request that does not end with a partial row reads chat.jsonl for no \`[CONTINUE]\` record." Only after a partial row does a request end with addInterruptedSentinel's [CONTINUE], the one a record follows (recordSentContinue's doc), and HistoryService reads the newest row under the history lock, so any other read is work on the request's path for nothing.`,
    limits: `${SCOPE} Judged on the reads of the newest rows (HistoryService.getLastMessages) that recordRequestRows makes, its own or recordSentContinue's, through the HistoryService it is given while each request's records are written. Whether a request ends with a partial row is read from its newest row (PromptPayload.providerRequestMessages) as chat.jsonl stores it. A request that ends with a partial row may read: no law counts its reads. Only a turn's first request is built from rows (L2). ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkRecordReads(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      // Turn 0 ends with its user row: no record follows it.
      name: "a message's request reads chat.jsonl for a record",
      law: "a request that ends with no partial row reads no record",
      difference: "not with a partial row",
      history: { constructed: "a Stop after a step, then resume" },
      corrupt: (trace) => editValue(trace, "turn 0: record reads", () => 1),
    },
    {
      // The resume after an answer ends with AgentSession's [CONTINUE] row, a user row.
      name: "a resume after an answer reads chat.jsonl for a record",
      law: "a request that ends with no partial row reads no record",
      difference: "not with a partial row",
      history: { constructed: "an answer, then resume" },
      corrupt: (trace) => editValue(trace, "turn 1: record reads", () => 1),
    },
  ],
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

/** The trace with the checkpoint `checkpoint`'s value replaced by `edit`'s result (a copy). */
function editValue(
  trace: readonly Observation[],
  checkpoint: string,
  edit: (value: unknown) => unknown
): Observation[] {
  return trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: edit(observation.value) }
      : observation
  );
}

const FAILED_WRITE = "a Stop after a step, then a resume whose [CONTINUE] record write fails";

oracleProperty({
  id: "request-prefix-failed-record-write",
  // The records' writers: what they do when the write fails is what this law judges.
  owns: [
    "src/node/services/turnContextAssembler.ts#recordRequestRows",
    "src/node/services/turnContextAssembler.ts#recordSentContinue",
  ],
  law: {
    statement:
      "For every request whose row write fails, the request still goes out and the failure is logged.",
    authority: `AGENTS.md self-healing rule: invalid persisted state is sanitized or filtered at load/request time, never allowed to brick a workspace. ${DECISION_R7}: For every request whose row write fails, the request still goes out and the failure is logged (Option A). ${DECISION_R7} (F7L, round 8, Option A): "the failure is logged" means exactly one warning that names the workspace and carries the write's error, and no warning when no write failed. HistoryService returns its failures (it never throws them), and recordSentContinue's and recordRequestRows's docs say a row whose write fails stays as it was.`,
    limits: `${SCOPE} The driver fails the one record write of the turn the history picks, its record row's (an agent switch note or a new MCP Apps context block, the [CONTINUE] folded in) or recordSentContinue's (the HistoryService recordRequestRows is given returns an error and writes nothing), and drives the same chat again with every write working. The law judges the request whose write failed: it goes out with the bytes the working run sends, and the warnings the log feed receives while its records are written are one that names the workspace and carries the write's error. A request whose write works logs none, in either run: a warning there reports a failure that did not happen. The requests after the failure are not compared: their rebuild reads the row without its record. ${NOT_GENERATED}`,
  },
  histories: failedWriteHistories,
  resolve: resolveFailedWrite,
  model: (plan) => expectedOf(plan),
  reached: (plan) => FAILED_WRITE_STATE_NAMES.filter((state) => FAILED_WRITE_STATES[state](plan)),
  driver: replayFailedWrite,
  check: (plan, observations) => checkFailedWrite(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      name: "the failed write logs nothing",
      law: "a failed row write still sends and logs",
      difference: "logged 0 warnings",
      history: { constructed: FAILED_WRITE },
      corrupt: (trace) => editValue(trace, "turn 1: record warnings", () => []),
    },
    {
      name: "the failed write of the switch note's row logs nothing",
      law: "a failed row write still sends and logs",
      difference: "logged 0 warnings",
      history: { constructed: "an agent switch at a message whose row record write fails" },
      corrupt: (trace) => editValue(trace, "turn 1: record warnings", () => []),
    },
    {
      name: "the failed write's warning names no workspace",
      law: "a failed row write still sends and logs",
      difference: "names the workspace",
      history: { constructed: FAILED_WRITE },
      corrupt: (trace) =>
        editValue(trace, "turn 1: record warnings", (warnings) =>
          (warnings as string[]).map((warning) => warning.replaceAll(WORKSPACE_ID, ""))
        ),
    },
    {
      name: "the request whose write failed does not go out",
      law: "a failed row write still sends and logs",
      difference: "did not go out",
      history: { constructed: FAILED_WRITE },
      corrupt: (trace) => editValue(trace, "turn 1: sent", () => []),
    },
    {
      name: "the request whose write failed drops its [CONTINUE]",
      law: "a failed row write still sends and logs",
      difference: "differs from the one the chat sends when the write works",
      history: { constructed: FAILED_WRITE },
      corrupt: (trace) =>
        editValue(trace, "turn 1: sent", (sent) =>
          (sent as Body[]).map((body) =>
            dropBlocks(
              body,
              (block) => block.text === "[CONTINUE]" || block.content === "[CONTINUE]"
            )
          )
        ),
    },
    {
      name: "a working write logs a failure",
      law: "a failed row write still sends and logs",
      difference: "whose record write worked",
      history: { constructed: FAILED_WRITE },
      corrupt: (trace) =>
        editValue(trace, "working: turn 1: record warnings", () => [
          `Failed to record ${WORKSPACE_ID}`,
        ]),
    },
  ],
});

/** The switched wake's first request with the output of search `callId` rewritten by `output`. */
const switchedOutputSent = (
  trace: readonly Observation[],
  index: number,
  callId: string,
  output: (sent: unknown) => unknown
) =>
  editSent(trace, index, 0, (body) =>
    replaceBlocks(
      body,
      (block) =>
        (block.type === "function_call_output" && block.call_id === callId) ||
        (block.role === "tool" && block.tool_call_id === callId),
      (block) => {
        // OpenRouter's Chat Completions carries a result as a `tool` message's content.
        const field = block.role === "tool" ? "content" : "output";
        return { ...block, [field]: JSON.stringify(output(JSON.parse(String(block[field])))) };
      }
    )
  );

oracleProperty({
  id: "request-prefix-search-to-another-client",
  // The client form and the parts it reads: what StreamManager stores for a search, the placement
  // a native result gets, and the interrupted answer of an open call.
  owns: [
    "src/node/utils/messages/anthropicServerToolReplay.ts#anthropicServerToolsForClient",
    "src/node/utils/messages/anthropicServerToolReplay.ts#serverToolResultPlacement",
    "src/node/utils/messages/anthropicServerToolReplay.ts#holdOpenServerToolCalls",
    "src/node/utils/messages/anthropicServerToolReplay.ts#placeDeferredServerToolResults",
    "src/node/utils/messages/answerInterruptedToolCalls.ts#answerInterruptedToolCalls",
    "src/node/services/turnEngine/StepApply.ts#storeToolResult",
    "src/node/services/turnEngine/partFold.ts#foldToolCall",
    "src/node/services/turnEngine/partFold.ts#foldToolResult",
    "src/node/services/turnEngine/partFold.ts#foldToolError",
    "src/node/services/turnEngine/partFold.ts#storesNativeServerTool",
  ],
  law: {
    statement: L7_RULE,
    authority: `${DECISION_R7}: (L7, Option A) "${L7_RULE}" anthropicServerToolReplay.ts clientForm: "That provider never saw the native blocks, so it gets the tool call and result Xum sent before #5887." ${DECISIONS}`,
    limits: `${SCOPE} The other client is OpenAI Responses, the driver's other wire, or Claude through OpenRouter (OpenAI Chat Completions, read as the same items by switchedBody), the route where the provider anthropicServerToolsForClient reads is the Anthropic wire and the options namespace is \`openrouter\`; the switched wake runs once, after an Anthropic chat's final wake: the rest of that request and the requests after it are no law's (L1-L3 and L6 are one client's; L4, L5 and the laws of a request's records, D1, the record writes and reads laws and the failed-write law's no-warning half, judge it too). A call's input and a result's output are compared as data, since each goes out as JSON text whose key order is the SDK's. A failed search's output is the one StreamManager stores for the transcript (observed: Xum's \`{success: false, error}\` record, its error the SDK's error object as JSON). ${NOT_GENERATED}`,
  },
  histories,
  resolve: resolveChat,
  model: (plan) => expectedOf(plan),
  reached: (plan) => reached(plan),
  driver: replayChat,
  check: (plan, observations) => checkSwitchedSearches(plan, observations),
  timeout: 300_000,
  calibrations: [
    {
      // clientForm without stripEncryptedContent: the results as the Anthropic provider streamed them.
      name: "the switched request keeps the results' ciphertext",
      law: "another client gets each search as a client call",
      history: { constructed: "every native web search kind, then a switch to another client" },
      corrupt: (trace) =>
        switchedOutputSent(trace, 2, "srvtoolu_t0s0", (results) =>
          (results as Body[]).map((result) => ({ ...result, encryptedContent: "enc-page" }))
        ),
    },
    {
      // What ignoreIncompleteToolCalls sent: the open search's call and its answer gone.
      name: "the switched request drops a search left open",
      law: "another client gets each search as a client call",
      difference: "goes out as 0 calls and 0 outputs",
      history: {
        constructed: "a deferred native web search, then a 500, then a switch to another client",
      },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          dropBlocks(body, (block) => block.call_id === "srvtoolu_t0s0")
        ),
    },
    {
      // The Chat Completions reader: a result's ciphertext in its `tool` message's content.
      name: "the request to OpenRouter keeps the results' ciphertext",
      law: "another client gets each search as a client call",
      history: {
        constructed: "every native web search kind, then a switch to Claude through OpenRouter",
      },
      corrupt: (trace) =>
        switchedOutputSent(trace, 2, "srvtoolu_t0s0", (results) =>
          (results as Body[]).map((result) => ({ ...result, encryptedContent: "enc-page" }))
        ),
    },
    {
      // What the native form sends there: the OpenRouter provider sends the call among the
      // assistant's tool_calls and drops a provider-executed result (read in its converter).
      name: "the request to OpenRouter sends a search's call without its result",
      law: "another client gets each search as a client call",
      difference: "goes out as 1 calls and 0 outputs",
      history: {
        constructed: "every native web search kind, then a switch to Claude through OpenRouter",
      },
      corrupt: (trace) =>
        editSent(trace, 2, 0, (body) =>
          dropBlocks(
            body,
            (block) => block.role === "tool" && block.tool_call_id === "srvtoolu_t0s0"
          )
        ),
    },
  ],
});
