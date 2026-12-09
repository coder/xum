/**
 * This oracle owns the promise that every request Xum sends repeats the one before it: inside a
 * turn each step's request extends the last, and the first request after a turn boundary, rebuilt
 * from chat.jsonl, repeats the turn's last request byte for byte. It checks the bodies the real
 * Anthropic and OpenAI SDKs put on the wire, and owns the rebuild (`assemblePromptPayload`,
 * `prepareMessagesForProvider`), the in-turn step pass, the replay helpers they call, the history
 * read guard, and the step code that records what a step sent.
 *
 * ```ts
 * rebuild(chat.jsonl after a turn) // → the turn's last request ++ its last response ++ the new user row
 * turn.steps[i + 1].request // → steps[i].request ++ steps[i].response ++ steps[i].results
 * rebuild(chat.jsonl) // → one assistant message per step, each call answered once, same error flag
 * rebuild(chat.jsonl, fresh HistoryService) // → rebuild(chat.jsonl)
 * rebuild(any chat.jsonl StreamManager writes) // → returns
 * rebuild(chat.jsonl, MCP Apps context) // → the context before the row it first rode on, while unchanged
 * ```
 *
 * A tool throws `boom` in step 1. Step 2's request answers the call with `Error: boom`, flagged as
 * an error. The turn ends, and the next turn rebuilds the same call from chat.jsonl: if the rebuild
 * writes the result from the stored error object as `{"success":false,"error":"boom"}`, the
 * request differs from the one before it at that result. The prompt cache misses from there, and
 * the model no longer sees that the call failed. Nothing breaks visibly: every request is valid.
 *
 * Three parts make the behavior. The sent request: what the SDK put on the wire for a step, built
 * in-turn from the SDK's own step results by the step pass. The row: what StreamManager persisted
 * for the same step, which is all the rebuild has. The boundary: every point where the next
 * request is rebuilt from rows instead of extended in memory (a new user message, a resume after a
 * Stop, a retry after a provider error, a reload).
 *
 * For every chat and every boundary, the rebuilt request is the turn's last sent request (system
 * prompt, tools and every message), then that step's response, then only the user rows that
 * arrived since that request read history ("the next request repeats the last"; "the next turn's
 * rebuild sends the bytes the turn sent", anthropicThinkingReplay.ts). For every turn, each
 * request is the one before it plus that step's response and results, except where the turn's
 * thinking-strip receipt removes thinking ("steps only append"). For every rebuild, each step
 * appears as one assistant message with its blocks in produced order (its thinking as produced, or
 * removed as a whole where a thinking-strip receipt applies), each call has exactly one
 * result right after it with the content and error flag the turn sent, no turn vanishes, and two
 * user rows stay two blocks ("the same conversation"). A rebuild by a fresh HistoryService equals
 * the live one ("a reload changes nothing"), and no build of a history StreamManager wrote throws,
 * even after rows edited by hand, while an MCP result Xum cannot read reaches the request in its
 * JSON form ("no throw"). The MCP Apps context rides on the user row it
 * first rode on while it is unchanged, and a changed one rides before the newest request ("the
 * context stays where it rode"). A broken law shows as a prompt-cache miss from the first
 * differing block, or as a model that sees a different conversation than the one it took part in.
 *
 * The model is the generating script and the captured bytes. The script (requestByteParityModel)
 * says which blocks each step streamed in which order, what each call returned or threw, and which
 * user rows arrived; from it the model renders the last response and the new user row in each
 * wire's documented form, and predicts the conversation. The captured bytes say what each turn
 * sent. A fixed normalization list stands between the two: cache markers, Anthropic's default
 * `caller`, the OpenAI reference form (an `item_reference` equals the output item it names, and
 * item ids are not rendered), and an OpenAI message's `phase`. The driver runs each chat through
 * the real StreamManager, the real SDK providers behind a fake fetch, a real HistoryService, and
 * assemblePromptPayload at each turn's start, and records every body, a reload's build, and every
 * error. Chats mix thinking (signed, redacted, cut by a Stop), text, parallel calls, 21 tool
 * kinds, user images, MCP Apps context (the same on every request, or one that changes, opens
 * late, or closes and opens again) and item-id tags, `/workflow` commands between turns (UI-only
 * rows), and rows that arrive while a request is built, on Anthropic Messages and on OpenAI
 * Responses with `store` unset or false; each turn ends complete, stopped, or with a 500, 529 or
 * 400, and the next begins with a user row or a resume. Constructed histories put each known
 * break into every campaign.
 *
 * Limits: thinking after an Anthropic native server tool is removed on rebuild for the whole
 * segment (#5887's containment), so the next-request law compares such chats without thinking. An
 * agent or model switch, a tool-set change, compaction and a new context window change the
 * request on purpose and are not generated, nor are instruction-file, skill-index and
 * tool-instruction changes inside a segment, or a thinking-level change between turns. Text
 * after a call in one response is outside the documented response order, and Anthropic signs
 * every thinking block it finishes, so neither is generated (a block without a signature appears
 * only where a Stop cuts it). Live cache hits are not observed here.
 */

import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import { driveChat, type RowWrite } from "./requestByteParityDriver";
import {
  chatArbitrary,
  contextChatArbitrary,
  entriesOf,
  finalResponseEntries,
  HAND_EDITED_CALLS,
  handEditedChatArbitrary,
  REFUSED_TURN_CALL,
  headOf,
  isSyntheticTrigger,
  isThinking,
  lateRowEntries,
  legacyChatArbitrary,
  legacyEntries,
  legacyReceiptStrips,
  owedContextPlaces,
  repliesOf,
  resolveChat,
  responseEntries,
  resultCallId,
  SIGNATURE_ERROR,
  STEP_TEXTS,
  stripsThinking,
  SYSTEM,
  userRowEntries,
  userTextsOf,
  type ChatHistory,
  type ChatPlan,
  type Entry,
  type RequestHead,
  type StepHistory,
  type StepPlan,
  type TurnHistory,
} from "./requestByteParityModel";

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06 (recommendations approved), applied by the oracle program lead under his delegation, 2026-12-08";
const LEAD =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
const LEAD_LATER =
  "Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), 2026-12-09";

const L1 = "the next request repeats the last";
const L2 = "steps only append";
const L3 = "the same conversation";
const L4 = "a reload changes nothing";
const L5 = "no throw";
const L6 = "the context stays where it rode";
const L7 = "a record write changes its row";

/** Indexes into STEP_TEXTS. */
const TEXT = { plain: 0, whitespace: 2, quoted: STEP_TEXTS.length - 1 } as const;

// ---------------------------------------------------------------------------------------------
// The trace: per turn, the build of its first request (live and reloaded), every body it sent,
// and its start error.
// ---------------------------------------------------------------------------------------------

interface Run {
  builds: Map<number, { live: unknown; reload: unknown }>;
  sent: Map<number, unknown[]>;
  errors: Map<number, unknown>;
}

function runOf(observations: readonly Observation[]): Run {
  const run: Run = { builds: new Map(), sent: new Map(), errors: new Map() };
  for (const { checkpoint, value } of observations) {
    const [kind, index] = checkpoint.split(" ");
    const t = Number(index);
    if (kind === "build") run.builds.set(t, value as { live: unknown; reload: unknown });
    if (kind === "sent") run.sent.set(t, value as unknown[]);
    if (kind === "turn") run.errors.set(t, value);
  }
  return run;
}

/** The first entry where two entry lists differ, for the failure's message. */
function firstDifference(actual: Entry[], expected: Entry[]): string {
  const length = Math.max(actual.length, expected.length);
  for (let i = 0; i < length; i++) {
    if (JSON.stringify(actual[i]) !== JSON.stringify(expected[i])) {
      const shown = (entry: Entry | undefined) =>
        entry === undefined ? "nothing" : JSON.stringify(entry).slice(0, 300);
      return `entry ${i} of ${actual.length} is ${shown(actual[i])}; owed ${shown(expected[i])} (of ${expected.length})`;
    }
  }
  return "the entries differ";
}

const withoutThinking = (entries: Entry[]): Entry[] =>
  entries.filter((entry) => !isThinking(entry));

/** Decision D2: a segment with a native server tool compares without thinking. */
const searchedBefore = (plan: ChatPlan, t: number): boolean =>
  plan.wire === "anthropic" &&
  plan.turns
    .slice(0, t)
    .some((turn) => turn.steps.some((step) => step.parts.some((part) => part.type === "search")));

function compareEntries(
  checkpoint: string,
  law: string,
  actual: Entry[],
  expected: Entry[]
): Verdict | undefined {
  return differs(checkpoint, law, actual, expected, firstDifference(actual, expected));
}

// ---------------------------------------------------------------------------------------------
// L1: the next request repeats the last.
// ---------------------------------------------------------------------------------------------

/**
 * How a boundary compares thinking: exactly; not at all (a segment with an Anthropic native
 * server tool, decision D2); removed as a whole where a thinking-strip receipt applies, so the
 * rebuild may drop the earliest thinking blocks, never one block among them; or removed entirely,
 * where an older Xum's receipt strips the whole segment.
 */
type ThinkingRule = "exact" | "ignored" | "whole" | "stripped";

/** What one boundary's rebuild owes, or why the trace cannot say. */
type Owed =
  | {
      t: number;
      entries: Entry[];
      /** The system prompt and the tools section; null where the law does not compare them. */
      head: RequestHead | null;
      thinking: ThinkingRule;
    }
  | { t: number; missing: string };

/**
 * L1's model: the turn's last sent request (its system prompt, tools section and every
 * message), its last response, then the rows that arrived since: the one that arrived while the
 * request was built, then the new user row.
 */
function owedRepeats(plan: ChatPlan, observations: readonly Observation[]): Owed[] {
  const run = runOf(observations);
  return plan.turns.slice(1).map(({ index: t }): Owed => {
    const last = run.sent.get(t - 1)?.at(-1);
    if (last === undefined) return { t, missing: `turn ${t - 1} sent no request` };
    return {
      t,
      entries: [
        ...entriesOf(plan, last),
        ...finalResponseEntries(plan, plan.turns[t - 1]),
        ...lateRowEntries(plan, t - 1),
        ...userRowEntries(plan, t),
      ],
      head: headOf(plan, last),
      thinking: searchedBefore(plan, t)
        ? "ignored"
        : legacyReceiptStrips(plan, t)
          ? "stripped"
          : "exact",
    };
  });
}

/** True when `actual` is `owed` with its earliest thinking blocks removed, the rest kept. */
function thinkingRemovedAsWhole(actual: Entry[], owed: Entry[]): boolean {
  const kept = actual.filter(isThinking);
  const produced = owed.filter(isThinking);
  return (
    differs("", "", withoutThinking(actual), withoutThinking(owed)) === undefined &&
    differs("", "", kept, produced.slice(produced.length - kept.length)) === undefined
  );
}

/** Each boundary's rebuild (the turn's first request) against what it owes. */
function checkRebuilds(
  plan: ChatPlan,
  observations: readonly Observation[],
  owed: Owed[],
  law: string
): Verdict {
  const run = runOf(observations);
  for (const boundary of owed) {
    const checkpoint = `sent ${boundary.t}`;
    if ("missing" in boundary) return violation(checkpoint, boundary.missing, law);
    const rebuilt = run.sent.get(boundary.t)?.[0];
    if (rebuilt === undefined)
      return violation(checkpoint, `turn ${boundary.t} sent no request`, law);
    if (boundary.head !== null) {
      const head = differs(
        checkpoint,
        law,
        headOf(plan, rebuilt),
        boundary.head,
        "the rebuilt request's system prompt or tools differ from the last request's"
      );
      if (head) return head;
    }
    const actual = entriesOf(plan, rebuilt);
    const verdict =
      boundary.thinking === "ignored"
        ? compareEntries(
            checkpoint,
            law,
            withoutThinking(actual),
            withoutThinking(boundary.entries)
          )
        : boundary.thinking === "stripped"
          ? compareEntries(checkpoint, law, actual, withoutThinking(boundary.entries))
          : compareEntries(checkpoint, law, actual, boundary.entries);
    if (
      verdict &&
      !(boundary.thinking === "whole" && thinkingRemovedAsWhole(actual, boundary.entries))
    )
      return verdict;
  }
  return pass;
}

/** Every string a value holds, in order. */
const textsOf = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(textsOf)
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(textsOf)
        : [];

/** L3's system clause: every request the chat sent carries its instruction text (SYSTEM). */
function checkSystemSections(plan: ChatPlan, observations: readonly Observation[]): Verdict {
  for (const [t, bodies] of runOf(observations).sent) {
    for (const [j, body] of bodies.entries()) {
      if (!textsOf(headOf(plan, body).system).join("").includes(SYSTEM))
        return violation(
          `sent ${t}`,
          `request ${j} sends a system section without the chat's instruction text`,
          L3
        );
    }
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// L2: steps only append.
// ---------------------------------------------------------------------------------------------

const callIds = (step: StepPlan): string[] =>
  step.parts.flatMap((part) => (part.type === "call" ? [part.call.id] : []));

/** What one in-turn request owes: the request before it plus the step's response, then results. */
interface OwedStep {
  t: number;
  /** The index of the request in the turn. */
  j: number;
  head: Entry[];
  /** The calls whose results come next, in order; null after a reply that was an error. */
  ids: string[] | null;
  strip: boolean;
}

/**
 * L2's model. A retry repeats its request; a step's request is the request before it plus the
 * step's response, then one result per call in call order (then any tool media). The strip moves
 * forward only: once the turn wrote a receipt (a rejected signature, a native server tool), the
 * pairs after it compare without thinking (promptCachePrefix.inTurnVsRebuild.test.ts:836, :897).
 */
function owedSteps(plan: ChatPlan, observations: readonly Observation[]): OwedStep[] | string {
  const run = runOf(observations);
  const owed: OwedStep[] = [];
  for (const turn of plan.turns) {
    const bodies = run.sent.get(turn.index);
    if (bodies === undefined) continue;
    const replies = repliesOf(turn);
    if (bodies.length !== replies.length) {
      return `turn ${turn.index} sent ${bodies.length} requests; its script answers ${replies.length}`;
    }
    let strip = false;
    for (const [j, reply] of replies.slice(0, -1).entries()) {
      strip ||=
        reply.kind === "error" ? reply.repair : reply.step.parts.some((p) => p.type === "search");
      const response = reply.kind === "error" ? [] : responseEntries(plan, reply.step);
      owed.push({
        t: turn.index,
        j: j + 1,
        head: [...entriesOf(plan, bodies[j]), ...response],
        ids: reply.kind === "error" ? null : callIds(reply.step),
        strip,
      });
    }
  }
  return owed;
}

function checkSteps(
  plan: ChatPlan,
  observations: readonly Observation[],
  owed: OwedStep[] | string
): Verdict {
  if (typeof owed === "string") return violation("sent", owed, L2);
  const run = runOf(observations);
  for (const { t, j, head, ids, strip } of owed) {
    const checkpoint = `sent ${t}`;
    const shown = (entries: Entry[]) => (strip ? withoutThinking(entries) : entries);
    const owedHead = shown(head);
    const sent = shown(entriesOf(plan, run.sent.get(t)?.[j]));
    const verdict = compareEntries(checkpoint, L2, sent.slice(0, owedHead.length), owedHead);
    if (verdict) return verdict;
    const tail = sent.slice(owedHead.length);
    const answered =
      ids === null
        ? { first: [], rest: tail.length }
        : {
            first: tail.slice(0, ids.length).map(resultCallId),
            rest: tail.slice(ids.length).filter((entry) => resultCallId(entry) !== null).length,
          };
    const tailVerdict = differs(
      checkpoint,
      L2,
      answered,
      { first: ids ?? [], rest: 0 },
      `request ${j} adds ${JSON.stringify(answered)} after its head; owed results ${JSON.stringify(ids ?? [])} and nothing else`
    );
    if (tailVerdict) return tailVerdict;
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// L3: the same conversation.
// ---------------------------------------------------------------------------------------------

/**
 * L3's model: the conversation a rebuild at each boundary must show, from the script: each
 * turn's user row, each step's blocks in produced order with, right after them, the results and
 * tool media the turn sent for its calls (read from the request after the step), the last step's
 * response, the row that arrived while the turn's request was built, and the new user row. A step
 * a provider error cut off never answered is not in it.
 * A thinking-strip receipt may remove thinking as a whole, never one block of it.
 */
function owedConversations(plan: ChatPlan, observations: readonly Observation[]): Owed[] {
  const run = runOf(observations);
  const owed: Owed[] = [];
  // An exchange an older Xum wrote opens every request; its results are read from the first.
  const first = run.sent.get(0)?.[0];
  const firstEntries = first === undefined ? [] : entriesOf(plan, first);
  const prelude = legacyEntries(plan, (callId) =>
    firstEntries.find((entry) => resultCallId(entry) === callId)
  );
  if (typeof prelude === "string") return [{ t: 1, missing: prelude }];
  const entries: Entry[] = [...prelude];
  for (const turn of plan.turns) {
    const t = turn.index;
    if (t > 0) {
      owed.push({
        t,
        entries: [...entries, ...userRowEntries(plan, t)],
        head: null,
        thinking: legacyReceiptStrips(plan, t)
          ? "stripped"
          : plan.turns.slice(0, t).some(stripsThinking)
            ? "whole"
            : "exact",
      });
    }
    entries.push(...userRowEntries(plan, t));
    for (const [j, reply] of repliesOf(turn).entries()) {
      if (reply.kind !== "step" || callIds(reply.step).length === 0) continue;
      entries.push(...responseEntries(plan, reply.step));
      const after = run.sent.get(t)?.[j + 1];
      if (after === undefined)
        return [...owed, { t: t + 1, missing: `turn ${t} sent no request ${j + 1}` }];
      const sent = entriesOf(plan, after);
      const first = sent.findIndex((entry) => resultCallId(entry) === callIds(reply.step)[0]);
      if (first < 0) {
        return [
          ...owed,
          {
            t: t + 1,
            missing: `turn ${t}'s request ${j + 1} answers no call of its step ${reply.step.index}`,
          },
        ];
      }
      entries.push(...sent.slice(first));
    }
    entries.push(...finalResponseEntries(plan, turn), ...lateRowEntries(plan, t));
  }
  return owed;
}

// ---------------------------------------------------------------------------------------------
// L4 and L5.
// ---------------------------------------------------------------------------------------------

function checkReload(plan: ChatPlan, observations: readonly Observation[]): Verdict {
  const run = runOf(observations);
  for (const [t, build] of run.builds) {
    const verdict = differs(
      `build ${t}`,
      L4,
      build.reload,
      build.live,
      "the reload's build differs from the live build"
    );
    if (verdict) return verdict;
  }
  return run.builds.size === plan.turns.length
    ? pass
    : violation(`build ${run.builds.size}`, "the chat stopped before its last turn's build", L4);
}

const threw = (view: unknown): string | null =>
  typeof view === "object" && view !== null && "threw" in view ? String(view.threw) : null;

function checkNoThrow(plan: ChatPlan, observations: readonly Observation[]): Verdict {
  const run = runOf(observations);
  for (const turn of plan.turns) {
    const build = run.builds.get(turn.index);
    if (build === undefined) return violation(`build ${turn.index}`, "no build was recorded", L5);
    const error = threw(build.live) ?? threw(build.reload);
    if (error !== null) return violation(`build ${turn.index}`, `the build threw ${error}`, L5);
    const started = run.errors.get(turn.index);
    if (started != null)
      return violation(
        `turn ${turn.index}`,
        `the turn did not start: ${JSON.stringify(started)}`,
        L5
      );
  }
  const edited =
    plan.handEdited === "unreadable MCP results" ? checkEditedResults(plan, run) : pass;
  return edited === pass ? checkRefusedResult(plan, run) : edited;
}

/**
 * L5's clause for the MCP result the refused turn holds without output: the fallback request,
 * the turn's last, is built from history and sends it as JSON null. The step request the model
 * refused carries the SDK's own in-turn conversion, which the clause does not judge.
 */
function checkRefusedResult(plan: ChatPlan, run: Run): Verdict {
  for (const turn of plan.turns) {
    if (turn.ending.kind !== "refusal") continue;
    const fallback = run.sent.get(turn.index)?.at(-1);
    const where = `turn ${turn.index}'s fallback request`;
    const entry = entriesOf(plan, fallback).find(
      (candidate) => resultCallId(candidate) === REFUSED_TURN_CALL
    );
    if (entry === undefined) return violation(where, `no result answers ${REFUSED_TURN_CALL}`, L5);
    const message = "the MCP result without output is not JSON null";
    const verdict = differs(where, L5, resultContent(entry), "null", message);
    if (verdict) return verdict;
  }
  return pass;
}

/** The content a result entry sends: Anthropic's `content`, OpenAI's `output`. */
function resultContent(entry: Entry): unknown {
  const block = entry.block as Record<string, unknown>;
  return block.type === "tool_result" ? block.content : block.output;
}

/** L5's clause: every request sends each edited call's result in its JSON form. */
function checkEditedResults(plan: ChatPlan, run: Run): Verdict {
  for (const [t, bodies] of run.sent) {
    for (const [j, body] of bodies.entries()) {
      const entries = entriesOf(plan, body);
      for (const call of HAND_EDITED_CALLS) {
        const where = `turn ${t} request ${j}`;
        const entry = entries.find((candidate) => resultCallId(candidate) === call.id);
        if (entry === undefined) return violation(where, `no result answers ${call.id}`, L5);
        const message = `${call.id}'s result is not its JSON form`;
        const verdict = differs(where, L5, resultContent(entry), call.sent, message);
        if (verdict) return verdict;
      }
    }
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// Rows an older Xum wrote: L5, L1 and L3.
// ---------------------------------------------------------------------------------------------

/** What a chat that starts with rows an older Xum wrote owes: L1's repeats, L3's conversations. */
interface LegacyOwed {
  repeats: Owed[];
  conversations: Owed[];
}

function checkLegacyRows(
  plan: ChatPlan,
  observations: readonly Observation[],
  owed: LegacyOwed
): Verdict {
  const noThrow = checkNoThrow(plan, observations);
  if (noThrow !== pass) return noThrow;
  const repeats = checkRebuilds(plan, observations, owed.repeats, L1);
  if (repeats !== pass) return repeats;
  const system = checkSystemSections(plan, observations);
  return system === pass ? checkRebuilds(plan, observations, owed.conversations, L3) : system;
}

// ---------------------------------------------------------------------------------------------
// L7: a record write changes its row.
// ---------------------------------------------------------------------------------------------

/** L7's check: each chat.jsonl write a build's request records made changed the row it wrote. */
function checkRecordWrites(_plan: ChatPlan, observations: readonly Observation[]): Verdict {
  for (const { checkpoint, value } of observations) {
    if (!checkpoint.startsWith("writes ")) continue;
    const idle = (value as RowWrite[]).find((write) => !write.changed);
    if (idle !== undefined)
      return violation(checkpoint, `row ${idle.row} was written with no change`, L7);
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// The MCP Apps context's place.
// ---------------------------------------------------------------------------------------------

/** Each turn's first request: its user rows, and the context before the row it rides on. */
function checkContextPlaces(
  plan: ChatPlan,
  observations: readonly Observation[],
  owed: ReturnType<typeof owedContextPlaces>
): Verdict {
  const run = runOf(observations);
  for (const { t, texts } of owed) {
    const first = run.sent.get(t)?.[0];
    if (first === undefined) return violation(`sent ${t}`, `turn ${t} sent no request`, L6);
    const verdict = differs(
      `sent ${t}`,
      L6,
      userTextsOf(plan, first),
      texts,
      "the MCP Apps context rides on another user row"
    );
    if (verdict) return verdict;
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// States: each a predicate over the plan.
// ---------------------------------------------------------------------------------------------

const stepsOf = (plan: ChatPlan): StepPlan[] => plan.turns.flatMap((turn) => turn.steps);
const callKinds = (plan: ChatPlan): string[] =>
  stepsOf(plan).flatMap((step) =>
    step.parts.flatMap((p) => (p.type === "call" ? [p.call.kind] : []))
  );
const calls = (kind: string) => (plan: ChatPlan) => callKinds(plan).includes(kind);
const followedBy =
  (ending: "stop" | "error", start: "message" | "resume") =>
  (plan: ChatPlan): boolean =>
    plan.turns.some((turn, t) => turn.ending.kind === ending && plan.turns[t + 1]?.start === start);
/** A no-progress poll step: one `task_await` call and nothing else. */
const isPoll = (step: StepPlan | undefined): boolean =>
  step?.parts.length === 1 &&
  step.parts[0].type === "call" &&
  step.parts[0].call.kind === "task_await";
const withCalls = (step: StepPlan): boolean => step.parts.some((part) => part.type === "call");

type StateTable = Record<string, (plan: ChatPlan) => boolean>;

const STATES: StateTable = {
  "a Stop, then a user message": followedBy("stop", "message"),
  "a Stop, then a resume": followedBy("stop", "resume"),
  "a provider error, then a retry": followedBy("error", "resume"),
  "a provider error, then a user message": followedBy("error", "message"),
  "a resume chain": (plan) =>
    plan.turns.some((turn, t) => turn.start === "resume" && plan.turns[t + 1]?.start === "resume"),
  "a Stop inside a thinking block": (plan) =>
    stepsOf(plan).some((step) =>
      step.parts.some((p) => p.type === "thinking" && p.signature == null)
    ),
  "redacted thinking": (plan) =>
    stepsOf(plan).some((step) => step.parts.some((p) => p.type === "redacted")),
  "a native web search": (plan) =>
    stepsOf(plan).some((step) => step.parts.some((p) => p.type === "search")),
  "a rejected thinking signature": (plan) => stepsOf(plan).some((step) => step.repair),
  "a rejected thinking signature at a turn's first step": (plan) =>
    plan.turns.some((turn) => turn.steps[0].repair),
  "a signature rejection with nothing to strip": (plan) =>
    plan.turns.some(
      (turn) => turn.ending.kind === "error" && turn.ending.message === SIGNATURE_ERROR
    ),
  "MCP Apps context": (plan) => plan.appContext,
  "item-id tags": (plan) => plan.tagIds,
  "a user image": (plan) => plan.turns.some((turn) => turn.image),
  "a thrown tool error": calls("fails"),
  "a run of no-progress polls": (plan) =>
    plan.turns.some((turn) =>
      turn.steps.some((step, s) => isPoll(step) && isPoll(turn.steps[s + 1]))
    ),
  "whitespace-only text before calls": (plan) =>
    stepsOf(plan).some(
      (step) => withCalls(step) && step.parts.some((p) => p.type === "text" && p.sent === null)
    ),
  "a model echo of a quoted label": (plan) =>
    stepsOf(plan).some((step) =>
      step.parts.some((p) => p.type === "text" && p.text === STEP_TEXTS[TEXT.quoted].written)
    ),
  "parallel calls after text": (plan) =>
    stepsOf(plan).some(
      (step) =>
        step.parts.some((p) => p.type === "text") &&
        step.parts.filter((p) => p.type === "call").length > 1
    ),
  "a tool that returns undefined": calls("returns_undefined"),
  "a tool output too deep": calls("deep_json"),
  "an MCP call without a server identity": calls("mcp_noid"),
  "an MCP part with a NUL": calls("mcp_link"),
  "an MCP image": calls("mcp_image"),
  "tool media": calls("attach_file"),
  "a row over 1 MB": calls("file_read_huge"),
  "an empty reply, then a user row": (plan) =>
    plan.turns.some(
      (turn, t) =>
        turn.ending.kind !== "error" &&
        finalResponseEntries(plan, turn).length === 0 &&
        plan.turns[t + 1]?.start === "message"
    ),
  "an OpenAI reference": (plan) =>
    plan.wire === "openai" &&
    stepsOf(plan).some(
      (step) =>
        withCalls(step) && step.parts.some((p) => p.type === "thinking" || p.type === "text")
    ),
  "OpenAI with store false": (plan) => plan.wire === "openai-store-false",
  "a lookalike tag in a call's input after unchanged text": (plan) =>
    stepsOf(plan).some(
      (step) =>
        step.parts.some((p) => p.type === "text" && p.sent === p.text) &&
        step.parts.some((p) => p.type === "call" && p.call.kind === "agent_lookalike")
    ),
  "a lookalike tag in signed thinking": (plan) =>
    stepsOf(plan).some((step) =>
      step.parts.some((p) => p.type === "thinking" && p.signature != null)
    ),
  "an image sent without text": (plan) =>
    plan.turns.some((turn) => turn.start === "message" && turn.trigger === ""),
  // Anthropic with thinking keeps a reply that is only thinking (finalResponseEntries).
  "a reply that is only thinking": (plan) =>
    plan.wire === "anthropic" &&
    plan.turns.some(
      (turn, t) =>
        t < plan.turns.length - 1 &&
        turn.ending.kind === "complete" &&
        finalResponseEntries(plan, turn).length > 0 &&
        finalResponseEntries(plan, turn).every(isThinking)
    ),
  "a row that arrives while the request is built": (plan) =>
    plan.turns.some((turn) => turn.late !== null),
  "a /workflow command between turns": (plan) => plan.turns.some((turn) => turn.workflow),
  "a goal continuation with item-id tags": (plan) =>
    plan.tagIds &&
    plan.turns.some((turn) => turn.start === "message" && isSyntheticTrigger(turn.trigger)),
  "rows edited by hand": (plan) => plan.handEdited === "no metadata",
  "MCP results Xum cannot read": (plan) => plan.handEdited === "unreadable MCP results",
  "an MCP result without output, then a refused step": (plan) => plan.refusal,
  "an older row without step boundaries": (plan) => plan.legacy === "no step boundaries",
  "an older receipt without its point": (plan) => plan.legacy === "a receipt without its point",
  "an older top-level signature": (plan) => plan.legacy === "a top-level signature",
  // The resume sent the sentinel after the partial row, and its reply left no block (F16).
  "a resume that adds no block, then a user row": (plan) =>
    plan.turns.some(
      (turn, t) =>
        turn.start === "resume" &&
        userRowEntries(plan, t).length > 0 &&
        turn.steps.length === 1 &&
        finalResponseEntries(plan, turn).length === 0 &&
        plan.turns[t + 1]?.start === "message"
    ),
};

/** The turn where the MCP Apps context first rides, if any. */
const firstContext = (plan: ChatPlan) => plan.turns.find((turn) => turn.context !== null);
/** The context of the nearest turn before `t` that has one. */
const contextBefore = (plan: ChatPlan, t: number): string | null =>
  plan.turns.slice(0, t).findLast((turn) => turn.context !== null)?.context ?? null;

/** The MCP Apps context property's states: how the context changes from turn to turn. */
const CONTEXT_STATES: StateTable = {
  "the context changes": (plan) =>
    plan.turns.some(
      (turn, t) => turn.context !== null && ![null, turn.context].includes(contextBefore(plan, t))
    ),
  "the context is unchanged at the next turn": (plan) =>
    plan.turns.some(
      (turn, t) => turn.context !== null && turn.context === plan.turns[t - 1]?.context
    ),
  "the context first rides on a later user message": (plan) => {
    const first = firstContext(plan);
    return first !== undefined && first.index > 0 && first.start === "message";
  },
  "the context first rides on a resume": (plan) => firstContext(plan)?.start === "resume",
  "the app closes, then opens with the same context": (plan) =>
    plan.turns.some(
      (turn, t) =>
        turn.context !== null &&
        plan.turns[t - 1]?.context === null &&
        contextBefore(plan, t) === turn.context
    ),
};

const reachedIn = (plan: ChatPlan): string[] =>
  Object.entries(STATES).flatMap(([name, entered]) => (entered(plan) ? [name] : []));
/** A property's states: the ones its law needs, and every other one counted. */
const statesFor = (required: string[]) => ({
  states: required,
  measured: Object.keys(STATES).filter((name) => !required.includes(name)),
});

// ---------------------------------------------------------------------------------------------
// Constructed histories: each known break, and each rebuild point, in every campaign.
// ---------------------------------------------------------------------------------------------

const step = (calls: StepHistory["calls"], fields: Partial<StepHistory> = {}): StepHistory => ({
  reasoning: "none",
  text: -1,
  calls,
  search: false,
  repair: false,
  ...fields,
});
const turn = (steps: StepHistory[], fields: Partial<TurnHistory> = {}): TurnHistory => ({
  start: "message",
  trigger: 0,
  image: false,
  workflow: false,
  late: false,
  steps,
  final: { reasoning: "none", text: 0 },
  ending: "complete",
  ...fields,
});
const chat = (turns: TurnHistory[], fields: Partial<ChatHistory> = {}): ChatHistory => ({
  wire: "anthropic",
  thinking: false,
  appContext: false,
  tagIds: false,
  turns,
  ...fields,
});
const EMPTY_FINAL = { reasoning: "none", text: 3 } as const;

/** Every constructed history by name, with the states it enters. */
const CONSTRUCTED: Record<string, { enters: string[]; history: ChatHistory }> = {
  "a thrown tool error (F3)": {
    enters: ["a thrown tool error"],
    history: chat([turn([step(["fails"], { text: TEXT.plain })])]),
  },
  "a thrown tool error on OpenAI (F3)": {
    enters: ["a thrown tool error", "an OpenAI reference"],
    history: chat([turn([step(["fails"], { text: TEXT.plain })])], { wire: "openai" }),
  },
  "a run of no-progress polls (F4)": {
    enters: ["a run of no-progress polls"],
    history: chat([turn([step(["task_await"]), step(["task_await"]), step(["bash"])])]),
  },
  "MCP Apps context (F5)": {
    enters: ["MCP Apps context", "item-id tags"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 })], {
      appContext: true,
      tagIds: true,
    }),
  },
  "whitespace-only text before calls (F6)": {
    enters: ["whitespace-only text before calls"],
    history: chat([turn([step(["bash"], { text: TEXT.whitespace }), step(["bash"])])]),
  },
  "a tool that returns undefined (F7)": {
    enters: ["a tool that returns undefined"],
    history: chat([turn([step(["returns_undefined"], { text: TEXT.plain })]), turn([])]),
  },
  "a tool output too deep (F8)": {
    enters: ["a tool output too deep"],
    history: chat([turn([step(["deep_json"])])]),
  },
  "an MCP call without a server identity (F9)": {
    enters: ["an MCP call without a server identity"],
    history: chat([turn([step(["mcp_noid", "mcp_text"])])]),
  },
  "an MCP part with a NUL (F10)": {
    enters: ["an MCP part with a NUL", "an MCP image"],
    history: chat([turn([step(["mcp_link", "mcp_image"])])], { wire: "openai" }),
  },
  // The empty row leaves the request, so the two user rows meet (decision D8).
  "an empty reply, then a user row (F11)": {
    enters: ["an empty reply, then a user row"],
    history: chat([turn([], { final: EMPTY_FINAL }), turn([], { trigger: 2 })]),
  },
  "a reasoning-only reply on OpenAI (F11)": {
    enters: ["an empty reply, then a user row"],
    history: chat(
      [turn([], { final: { reasoning: "signed", text: 3 } }), turn([], { trigger: 2 })],
      { wire: "openai", thinking: true }
    ),
  },
  "a native web search (F1)": {
    enters: ["a native web search"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed", text: TEXT.plain, search: true })], {
          final: { reasoning: "signed", text: 0 },
        }),
      ],
      {
        thinking: true,
      }
    ),
  },
  "parallel calls after text (F2)": {
    enters: ["parallel calls after text"],
    history: chat([turn([step(["bash", "string_result", "notes_tool"], { text: TEXT.plain })])]),
  },
  "a model echo of a quoted label (F13)": {
    enters: ["a model echo of a quoted label"],
    history: chat([turn([step(["bash"], { text: TEXT.quoted }), step(["bash"])])]),
  },
  // OpenAI with store on sends a step's text that follows its reasoning as an item_reference,
  // which renders the text the provider stored, not the renamed text (F15).
  "a model echo of a quoted label on OpenAI (F15)": {
    enters: ["a model echo of a quoted label", "an OpenAI reference"],
    history: chat(
      [turn([step(["bash"], { reasoning: "signed", text: TEXT.quoted }), step(["bash"])])],
      { wire: "openai", thinking: true }
    ),
  },
  "a Stop, then a resume chain": {
    enters: ["a Stop, then a resume", "a resume chain"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "signed", text: 1 },
          ending: "stop",
        }),
        turn([], { start: "resume", ending: "stop" }),
        turn([step(["bash"])], { start: "resume" }),
      ],
      { thinking: true }
    ),
  },
  "a Stop, then a user message": {
    enters: ["a Stop, then a user message", "a user image"],
    history: chat(
      [turn([step(["bash"])], { ending: "stop" }), turn([], { trigger: 1, image: true })],
      {
        wire: "openai-store-false",
      }
    ),
  },
  "a provider error, then a retry": {
    enters: ["a provider error, then a retry", "redacted thinking"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "redacted" })], { ending: "error 529" }),
        turn([], { start: "resume" }),
      ],
      { thinking: true }
    ),
  },
  "a provider error, then a user message": {
    enters: ["a provider error, then a user message", "OpenAI with store false"],
    history: chat(
      [turn([step(["bash"], { text: TEXT.plain })], { ending: "error 500" }), turn([])],
      {
        wire: "openai-store-false",
        thinking: true,
      }
    ),
  },
  "a Stop inside a thinking block": {
    enters: ["a Stop inside a thinking block", "a Stop, then a resume"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "unsigned", text: 0 },
          ending: "stop",
        }),
        turn([], { start: "resume" }),
      ],
      { thinking: true }
    ),
  },
  // Anthropic rejects a signature in a request that sends no thinking: the engine has nothing to
  // strip, so it sends nothing again and the turn ends on the 400.
  "a signature rejection with nothing to strip": {
    enters: ["a signature rejection with nothing to strip"],
    history: chat([turn([step(["bash"])], { ending: "error 400" })]),
  },
  "a rejected thinking signature": {
    enters: ["a rejected thinking signature"],
    history: chat(
      [
        turn([
          step(["bash"], { reasoning: "signed" }),
          step(["bash"], { reasoning: "signed", repair: true }),
        ]),
      ],
      { thinking: true }
    ),
  },
  // A synthetic row session_history hides gets no item-id tag.
  "a goal continuation with item-id tags": {
    enters: ["a goal continuation with item-id tags", "item-id tags"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 4 })], { tagIds: true }),
  },
  // The receipt keeps thinking from the repaired step's first part: a part index, not a step.
  "a rejected thinking signature two steps in": {
    enters: ["a rejected thinking signature"],
    history: chat(
      [
        turn([
          step(["bash"], { reasoning: "signed" }),
          step(["bash"], { reasoning: "signed" }),
          step(["bash"], { reasoning: "signed", repair: true }),
        ]),
        turn([], { trigger: 2 }),
      ],
      { thinking: true }
    ),
  },
  // The receipt strips the rows before it and keeps the turns after it.
  "a rejected thinking signature in a later turn": {
    enters: ["a rejected thinking signature"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "signed", text: 0 },
        }),
        turn([
          step(["bash"], { reasoning: "signed" }),
          step(["bash"], { reasoning: "signed", repair: true }),
        ]),
        turn([], { trigger: 2, final: { reasoning: "signed", text: 0 } }),
      ],
      { thinking: true }
    ),
  },
  // The earlier turn's thinking fails the later turn's first request: the receipt's point is
  // step 0, so its own row keeps every step's thinking.
  "a rejected thinking signature at a later turn's first step": {
    enters: [
      "a rejected thinking signature",
      "a rejected thinking signature at a turn's first step",
    ],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "signed", text: 0 },
        }),
        turn([
          step(["bash"], { reasoning: "signed", repair: true }),
          step(["bash"], { reasoning: "signed" }),
        ]),
        turn([], { trigger: 2, final: { reasoning: "signed", text: 0 } }),
      ],
      { thinking: true }
    ),
  },
  // The receipt strips the stopped row before it, whose cut thinking block replays nothing.
  "a Stop inside a thinking block, then a signature rejected in the next turn": {
    enters: [
      "a Stop inside a thinking block",
      "a Stop, then a user message",
      "a rejected thinking signature",
    ],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "unsigned", text: 0 },
          ending: "stop",
        }),
        turn([
          step(["bash"], { reasoning: "signed" }),
          step(["bash"], { reasoning: "signed", repair: true }),
        ]),
      ],
      { thinking: true }
    ),
  },
  "a row over 1 MB, and tool media": {
    enters: ["a row over 1 MB", "tool media"],
    history: chat([turn([step(["file_read_huge", "attach_file"])])]),
  },
  // The resume's request sent the sentinel; the next rebuild must keep it (F16).
  "an empty reply to a resume, then a user row (F16)": {
    enters: ["a Stop, then a resume", "a resume that adds no block, then a user row"],
    history: chat([
      turn([], { ending: "stop" }),
      turn([], { start: "resume", final: EMPTY_FINAL }),
    ]),
  },
  "a provider error on a resume, then a user row (F16)": {
    enters: [
      "a Stop, then a resume",
      "a provider error, then a user message",
      "a resume that adds no block, then a user row",
    ],
    history: chat(
      [
        turn([step(["bash"])], { ending: "stop" }),
        turn([], { start: "resume", ending: "error 500" }),
      ],
      { wire: "openai" }
    ),
  },
  // The step pass relabels the call's input and must keep the text before it (F13's pass).
  "a lookalike tag in a call's input after unchanged text": {
    enters: ["a lookalike tag in a call's input after unchanged text"],
    history: chat([turn([step(["agent_lookalike"], { text: TEXT.plain }), step(["bash"])])]),
  },
  "a lookalike tag in signed thinking on OpenAI": {
    enters: ["a lookalike tag in signed thinking", "an OpenAI reference"],
    history: chat([turn([step(["bash"], { reasoning: "signed", text: TEXT.plain })])], {
      wire: "openai",
      thinking: true,
    }),
  },
  "an image sent without text": {
    enters: ["an image sent without text", "item-id tags"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 3, image: true })], {
      tagIds: true,
    }),
  },
  "a reply that is only thinking": {
    enters: ["a reply that is only thinking"],
    history: chat(
      [turn([], { final: { reasoning: "signed", text: 3 } }), turn([], { trigger: 2 })],
      { thinking: true }
    ),
  },
  // The monitor wake gets a lower sequence than the reply its request never held.
  "a monitor wake while the request is built": {
    enters: ["a row that arrives while the request is built", "item-id tags"],
    history: chat([turn([step(["bash"])], { late: true }), turn([], { trigger: 2 })], {
      tagIds: true,
    }),
  },
  // The wake follows the stopped row, so it is the continuation signal: no [CONTINUE].
  "a monitor wake while a stopped turn's request is built": {
    enters: ["a row that arrives while the request is built", "a Stop, then a resume"],
    history: chat(
      [
        turn([step(["bash"], { text: TEXT.plain })], { ending: "stop", late: true }),
        turn([], { start: "resume" }),
      ],
      { wire: "openai" }
    ),
  },
  "a /workflow command between turns": {
    enters: ["a /workflow command between turns"],
    history: chat([turn([step(["bash"])]), turn([], { workflow: true, trigger: 2 })]),
  },
  // The UI-only rows sit after the stopped row, and the resume still sends [CONTINUE].
  "a /workflow command before a resume": {
    enters: ["a /workflow command between turns", "a Stop, then a resume"],
    history: chat(
      [turn([step(["bash"])], { ending: "stop" }), turn([], { start: "resume", workflow: true })],
      { wire: "openai-store-false" }
    ),
  },
  // Every row's metadata is read where the context rides and where item-id tags go.
  "an exchange edited by hand, without metadata": {
    enters: ["rows edited by hand", "MCP Apps context", "item-id tags"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 })], {
      appContext: true,
      tagIds: true,
      handEdited: "no metadata",
    }),
  },
  // The turns call the same MCP tool, so in-turn MCP results ride beside the edited row's.
  "MCP results Xum cannot read": {
    enters: ["MCP results Xum cannot read"],
    history: chat([turn([step(["mcp_text"])]), turn([], { trigger: 2 })], {
      handEdited: "unreadable MCP results",
    }),
  },
  "MCP results Xum cannot read, on OpenAI": {
    enters: ["MCP results Xum cannot read"],
    history: chat([turn([step(["mcp_text"])])], {
      wire: "openai",
      handEdited: "unreadable MCP results",
    }),
  },
  // The refused turn runs after this one; its fallback request is built from history.
  "an MCP result without output, then a refused step": {
    enters: ["an MCP result without output, then a refused step"],
    history: chat([turn([step(["mcp_text"])])], { refusal: true }),
  },
  "an MCP result without output, then a refused step, on OpenAI": {
    enters: ["an MCP result without output, then a refused step"],
    history: chat([turn([step(["bash"])])], { wire: "openai-store-false", refusal: true }),
  },
  // Calibrations run on a history that passes today, so each rejection is the corruption's.
  "MCP results with their server identity": {
    enters: ["an MCP image"],
    history: chat([turn([step(["mcp_text", "mcp_image"])])]),
  },
};

/**
 * The MCP Apps context property's histories: the app's zoom at each turn (the final monitor wake
 * keeps the last one). Kept apart from CONSTRUCTED: L1 and L3 compare a context that stays put.
 */
const CONTEXT_CONSTRUCTED: Record<string, { enters: string[]; history: ChatHistory }> = {
  // The new zoom leaves the first row for the second, and the wake keeps it there.
  "the map zooms in at the next message": {
    enters: ["the context changes", "the context is unchanged at the next turn"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 })], {
      zooms: [3, 4],
      tagIds: true,
    }),
  },
  "the map zooms in on a resume": {
    enters: ["the context changes"],
    history: chat([turn([step(["bash"])], { ending: "stop" }), turn([], { start: "resume" })], {
      zooms: [3, 4],
      wire: "openai",
    }),
  },
  // The partial answers the first row, so the context rides there, and the wake keeps it there.
  "the map opens on a resume": {
    enters: ["the context first rides on a resume", "the context is unchanged at the next turn"],
    history: chat([turn([step(["bash"])], { ending: "stop" }), turn([], { start: "resume" })], {
      zooms: [null, 3],
    }),
  },
  "the map opens at a later message": {
    enters: ["the context first rides on a later user message"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 })], {
      zooms: [null, 3],
      wire: "openai-store-false",
    }),
  },
  "the map stays at one zoom": {
    enters: ["the context is unchanged at the next turn"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 })], { zooms: [3, 3] }),
  },
  "the map closes, then opens at the same zoom": {
    enters: ["the app closes, then opens with the same context"],
    history: chat([turn([step(["bash"])]), turn([], { trigger: 2 }), turn([], { trigger: 1 })], {
      zooms: [3, null, 3],
    }),
  },
};

/** The legacy-rows property's histories: one per shape an older Xum wrote, then a turn. */
const LEGACY_CONSTRUCTED: Record<string, { enters: string[]; history: ChatHistory }> = {
  "an older row without step boundaries": {
    enters: ["an older row without step boundaries"],
    history: chat([turn([step(["bash"])]), turn([])], {
      thinking: true,
      legacy: "no step boundaries",
    }),
  },
  // The turn's own thinking goes with the segment's while the older receipt is the latest.
  "an older receipt without its point": {
    enters: ["an older receipt without its point"],
    history: chat(
      [
        turn([step(["bash"], { reasoning: "signed" })], {
          final: { reasoning: "signed", text: 1 },
        }),
        turn([]),
      ],
      { thinking: true, legacy: "a receipt without its point" }
    ),
  },
  "an older top-level signature": {
    enters: ["an older top-level signature"],
    history: chat([turn([step(["bash"])]), turn([])], {
      thinking: true,
      legacy: "a top-level signature",
    }),
  },
};

/**
 * A property's constructed histories. Each names only the states the property requires: a state
 * it merely counts is measured, and a constructed history may name only required ones.
 */
const constructedFor = (names: string[], required: string[], table = CONSTRUCTED) =>
  names.map((name) => {
    const entry = table[name];
    if (entry === undefined) throw new Error(`no constructed history ${name}`);
    return {
      name,
      enters: entry.enters.filter((state) => required.includes(state)),
      build: (): ChatHistory => entry.history,
    };
  });

// ---------------------------------------------------------------------------------------------
// Calibrations: corrupted traces each law must reject.
// ---------------------------------------------------------------------------------------------

/** The trace with turn `t`'s build writing the row of its first write once more, unchanged. */
function rewriteUnchanged(trace: readonly Observation[], t: number): readonly Observation[] {
  return trace.map((observation) => {
    if (observation.checkpoint !== `writes ${t}`) return observation;
    const writes = observation.value as RowWrite[];
    const row = writes.at(0)?.row ?? "a row";
    return { ...observation, value: [...writes, { row, changed: false }] };
  });
}

/** The trace with every request's body replaced by `edit(body)`. */
function editEveryBody(
  trace: readonly Observation[],
  edit: (body: Record<string, unknown>) => Record<string, unknown>
): readonly Observation[] {
  return trace.map((observation) =>
    observation.checkpoint.startsWith("sent ")
      ? {
          ...observation,
          value: (observation.value as Record<string, unknown>[]).map((body) =>
            edit(structuredClone(body))
          ),
        }
      : observation
  );
}

/** An Anthropic body without the blocks `drops` names. */
const withoutBlocks =
  (drops: (block: Record<string, unknown>) => boolean) =>
  (body: Record<string, unknown>): Record<string, unknown> => ({
    ...body,
    messages: (body.messages as { content: unknown }[]).map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? (message.content as Record<string, unknown>[]).filter((block) => !drops(block))
        : message.content,
    })),
  });
/** An Anthropic body whose first assistant message opens with a signed thinking block. */
function withFirstThinking(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages as { role: string; content: unknown }[];
  const first = messages.findIndex((message) => message.role === "assistant");
  return {
    ...body,
    messages: messages.map((message, i) =>
      i === first && Array.isArray(message.content)
        ? {
            ...message,
            content: [
              { type: "thinking", thinking: "kept", signature: "kept" },
              ...(message.content as unknown[]),
            ],
          }
        : message
    ),
  };
}
const withoutSignedThinking = (signature: string) =>
  withoutBlocks((block) => block.type === "thinking" && block.signature === signature);
const withoutResult = (callId: string) =>
  withoutBlocks((block) => block.type === "tool_result" && block.tool_use_id === callId);

/** The trace with turn `t`'s last request sent once more. */
function resendLast(trace: readonly Observation[], t: number): readonly Observation[] {
  return trace.map((observation) => {
    if (observation.checkpoint !== `sent ${t}`) return observation;
    const bodies = observation.value as unknown[];
    return { ...observation, value: [...bodies, structuredClone(bodies.at(-1))] };
  });
}

/** The trace with turn `t`'s body `j` replaced by `edit(body)`. */
function editBody(
  trace: readonly Observation[],
  t: number,
  j: number,
  edit: (body: Record<string, unknown>) => Record<string, unknown>
): readonly Observation[] {
  return trace.map((observation) => {
    if (observation.checkpoint !== `sent ${t}`) return observation;
    const bodies = [...(observation.value as Record<string, unknown>[])];
    bodies[j] = edit(structuredClone(bodies[j]));
    return { ...observation, value: bodies };
  });
}

/** Rewrites every Anthropic message's content blocks with `edit`. */
const editBlocks =
  (edit: (block: Record<string, unknown>) => Record<string, unknown>) =>
  (body: Record<string, unknown>): Record<string, unknown> => ({
    ...body,
    messages: (body.messages as { role: string; content: unknown }[]).map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? (message.content as Record<string, unknown>[]).map(edit)
        : message.content,
    })),
  });

/** An MCP result replayed without its server mark: the tool_result's content as a JSON string. */
const unmarkedMcp = editBlocks((block) =>
  block.type === "tool_result" && Array.isArray(block.content)
    ? { ...block, content: JSON.stringify({ content: block.content, isError: false }) }
    : block
);

/** The edited row's result for `callId`, rewritten by `edit`. */
const editedResult = (
  callId: string,
  edit: (block: Record<string, unknown>) => Record<string, unknown>
) =>
  editBlocks((block) =>
    block.type === "tool_result" && block.tool_use_id === callId ? edit(block) : block
  );

/** A lookalike tag neutralized in one request only. */
const neutralizedOnce = editBlocks((block) =>
  block.type === "tool_result" && typeof block.content === "string"
    ? { ...block, content: block.content.replace("hi", "hi (neutralized)") }
    : block
);

/** The second step's call folded into the first step's assistant message. */
function mergedSteps(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages as { role: string; content: Record<string, unknown>[] }[];
  const assistants = messages.filter((message) => message.role === "assistant");
  const [first, second] = assistants;
  if (first === undefined || second === undefined) return body;
  const moved = second.content.filter((block) => block.type === "tool_use");
  return {
    ...body,
    messages: messages.map((message) =>
      message === first
        ? { ...message, content: [...first.content, ...moved] }
        : message === second
          ? { ...message, content: second.content.filter((block) => block.type !== "tool_use") }
          : message
    ),
  };
}

interface AnthropicMessage {
  role: string;
  content: Record<string, unknown>[];
}
const isContextBlock = (block: Record<string, unknown>): boolean =>
  typeof block.text === "string" && block.text.startsWith("<mcp-app-context>");

/** The MCP Apps context moved to the start of the first or the last user message with a row. */
const movedContext =
  (to: "first" | "last") =>
  (body: Record<string, unknown>): Record<string, unknown> => {
    const messages = body.messages as AnthropicMessage[];
    const context = messages.flatMap((message) => message.content.filter(isContextBlock));
    const rest = messages
      .map((message) => ({
        ...message,
        content: message.content.filter((b) => !isContextBlock(b)),
      }))
      .filter((message) => message.content.length > 0);
    const rows = rest.filter(
      (message) => message.role === "user" && message.content.some((b) => b.type === "text")
    );
    const target = to === "first" ? rows[0] : rows.at(-1);
    return {
      ...body,
      messages: rest.map((message) =>
        message === target ? { ...message, content: [...context, ...message.content] } : message
      ),
    };
  };

function editBuild(
  trace: readonly Observation[],
  t: number,
  edit: (build: { live: unknown; reload: unknown }) => { live: unknown; reload: unknown }
): readonly Observation[] {
  return trace.map((observation) =>
    observation.checkpoint === `build ${t}`
      ? {
          ...observation,
          value: edit(structuredClone(observation.value) as { live: unknown; reload: unknown }),
        }
      : observation
  );
}

// ---------------------------------------------------------------------------------------------
// The properties.
// ---------------------------------------------------------------------------------------------

const RUNS = 8;
const shared = {
  resolve: resolveChat,
  driver: driveChat,
  reached: (plan: ChatPlan) => reachedIn(plan),
  timeout: 600_000,
} as const;
const generated = (required: string[], constructed: string[]) => ({
  arbitrary: chatArbitrary,
  runs: RUNS,
  fixedSeeds: [24],
  bases: 1,
  ...statesFor(required),
  constructed: constructedFor(constructed, required),
});

const AUTHORITY_REPEAT = `anthropicThinkingReplay.ts: "Rule for every prompt-cache fix: the next turn's rebuild sends the bytes the turn sent"; providerOutputSanitization.ts: "The next turn must repeat the exact bytes"; promptCachePrefix.inTurnVsRebuild.test.ts: "the next turn's first request repeats the previous turn's LAST step request (system, tools and every message), then appends"; mcpModelOutput.ts: "That rewrote the tool_result bytes at the next turn: the prompt cache missed from there"; messagePipeline.ts: "Restore each assistant row's step boundaries, so the rebuild splits messages where the in-turn steps did (prompt-cache prefix)".`;
const DECIDED = `${DECISION}: OpenAI parity means the same rendered tokens, so an item_reference equals the output item it names and item ids are not compared (D1); whitespace-only text is stripped in-turn too (D3); MCP Apps context stays on the user row it first rode on (D4); a tool resolving to undefined persists output null, and too-deep output persists the redaction the in-turn step sent (D5); every MCP call is marked with its server key (D6); the in-turn step and the rebuild apply one MCP NUL redaction order, #8309's (D7); an empty reply is dropped and the next user row joins the earlier user message as its own block (D8). ${LEAD}: a run of no-progress task_await polls replays as it was sent; the model's own text gets its writer's label in the step it was written.`;
const SERVER_TOOL_LIMIT =
  "Thinking in a chat with an Anthropic native server tool is not compared: the rebuild removes it for the whole segment (#5887's containment, D2).";

oracleProperty({
  id: "request-byte-parity-repeats",
  owns: [
    "src/node/services/messagePipeline.ts#prepareMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#assemblePromptPayload",
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeTextPart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#withoutItemIds",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#completedToolPart",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
  ],
  law: {
    statement:
      "For every chat and every boundary (a new user message, a resume after a Stop, a resume or a new message after a provider error), the first request rebuilt from chat.jsonl has the system prompt and tools section of the last request the turn sent, and its messages are that request's messages, then that request's response (nothing for an empty reply or a provider error), then only the user rows that arrived since that request read history (a row that arrived while it was built, then the new user row; no row that exists for the UI only), after the normalization list (cache markers, Anthropic's default caller, the OpenAI reference form, an OpenAI message's phase).",
    authority: `${AUTHORITY_REPEAT} ${DECIDED} ${LEAD}: L1 compares the system prompt and the tools section too (promptCachePrefix.inTurnVsRebuild.test.ts:375); an OpenAI message's phase is normalized, since a live rebuild that sent a message without the phase its in-turn request sent still cached that request's whole prefix (10,147 tokens). ${LEAD_LATER}: a thinking-level change between turns changes the request on purpose, like a model switch, and is not generated.`,
    limits: `${SERVER_TOOL_LIMIT} An agent or model switch and a tool-set change rebuild the system prompt and tools on purpose, and are not generated. Compaction and a new context window start cold on purpose and are not generated. Instruction-file, skill-index and tool-instruction changes inside a segment are not generated, nor is a thinking-level change between turns: the driver builds with assemblePromptPayload, below TurnRequestBuilder's thinking fold and its rebuild after sequencing, and aiService.test.ts judges what those rebuilds record ("a thinking fold's rebuild marks the partial row it sends [CONTINUE] after", "an admitted turn records the MCP Apps context anchor once its user row is sequenced"). A live cache hit is not observed.`,
  },
  histories: generated(
    [
      "a Stop, then a user message",
      "a Stop, then a resume",
      "a provider error, then a retry",
      "a provider error, then a user message",
      "a resume chain",
      "a Stop inside a thinking block",
      "a thrown tool error",
      "a run of no-progress polls",
      "MCP Apps context",
      "item-id tags",
      "whitespace-only text before calls",
      "a tool that returns undefined",
      "a tool output too deep",
      "an MCP call without a server identity",
      "an MCP part with a NUL",
      "an empty reply, then a user row",
      "an OpenAI reference",
      "OpenAI with store false",
      "a native web search",
      "a model echo of a quoted label",
      "a rejected thinking signature",
      "a rejected thinking signature at a turn's first step",
      "a row over 1 MB",
      "a resume that adds no block, then a user row",
      "a row that arrives while the request is built",
      "a /workflow command between turns",
      "an image sent without text",
      "a reply that is only thinking",
      "a goal continuation with item-id tags",
    ],
    // The rows edited by hand are L5's: L1 judges histories StreamManager writes.
    Object.keys(CONSTRUCTED).filter(
      (name) =>
        name !== "parallel calls after text (F2)" &&
        (CONSTRUCTED[name]?.history.handEdited ?? "none") === "none" &&
        CONSTRUCTED[name]?.history.refusal !== true
    )
  ),
  ...shared,
  model: owedRepeats,
  check: (plan, observations, owed) => checkRebuilds(plan, observations, owed, L1),
  calibrations: [
    {
      name: "an MCP result replayed without its server mark",
      law: L1,
      history: { constructed: "MCP results with their server identity" },
      corrupt: (trace) => editBody(trace, 1, 0, unmarkedMcp),
    },
  ],
});

oracleProperty({
  id: "request-byte-parity-steps",
  owns: [
    "src/node/services/messagePipeline.ts#prepareMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#assemblePromptPayload",
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeTextPart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#withoutItemIds",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#completedToolPart",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
  ],
  law: {
    statement:
      "For every turn, each request is the request before it plus that request's response, then one result per call in call order (then any tool media), and a retry after a provider error repeats its request; where the turn wrote a thinking-strip receipt (a rejected signature, a native server tool), the requests from there on compare without thinking.",
    authority: `promptCachePrefixMonitor.ts: "Within a turn the AI SDK extends each request from in-memory step results"; the thinking-strip tests at promptCachePrefix.inTurnVsRebuild.test.ts:836 and :897 decide the receipt. ${DECIDED}`,
    limits:
      "The images option at a step boundary (Anthropic's rule that the first image invalidates the messages cache) is not generated. The content of a step's results is what the turn sent and is judged at the next boundary. The system prompt and the tools section are not compared.",
  },
  histories: generated(
    [
      "a rejected thinking signature",
      "a native web search",
      "whitespace-only text before calls",
      "a model echo of a quoted label",
      "a run of no-progress polls",
      "parallel calls after text",
      "an OpenAI reference",
      "a provider error, then a retry",
      "a lookalike tag in a call's input after unchanged text",
      "a lookalike tag in signed thinking",
      "a signature rejection with nothing to strip",
    ],
    [
      "a rejected thinking signature",
      "a rejected thinking signature at a later turn's first step",
      "a signature rejection with nothing to strip",
      "a native web search (F1)",
      "whitespace-only text before calls (F6)",
      "a model echo of a quoted label (F13)",
      "a model echo of a quoted label on OpenAI (F15)",
      "a run of no-progress polls (F4)",
      "parallel calls after text (F2)",
      "a thrown tool error on OpenAI (F3)",
      "a provider error, then a retry",
      "a lookalike tag in a call's input after unchanged text",
      "a lookalike tag in signed thinking on OpenAI",
    ]
  ),
  ...shared,
  model: owedSteps,
  check: checkSteps,
  calibrations: [
    {
      name: "a lookalike tag neutralized in one step's request only",
      law: L2,
      history: { constructed: "whitespace-only text before calls (F6)" },
      corrupt: (trace) => editBody(trace, 0, 2, neutralizedOnce),
    },
    {
      name: "a resend after a signature rejection with nothing to strip",
      law: L2,
      history: { constructed: "a signature rejection with nothing to strip" },
      corrupt: (trace) => resendLast(trace, 0),
    },
  ],
});

oracleProperty({
  id: "request-byte-parity-conversation",
  owns: [
    "src/node/services/messagePipeline.ts#prepareMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#assemblePromptPayload",
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeTextPart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#withoutItemIds",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#completedToolPart",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
  ],
  law: {
    statement:
      "For every rebuild, each step the turn ran appears as one assistant message with its text, thinking and calls in the order produced, its thinking as produced or removed as a whole where a thinking-strip receipt applies (a native server tool, or a signature repair); each call has exactly one result right after its message, with the content and the error flag the turn sent; no turn vanishes; two user rows stay two blocks; and every request carries the chat's instruction text in its system section.",
    authority: `promptCachePrefix.inTurnVsRebuild.test.ts: "a step that opens with a tool call keeps its own assistant message", and the same error result (:679); messagePipeline.ts: "Restore each assistant row's step boundaries". ${DECIDED} ${LEAD}: thinking is removed as a whole where a thinking-strip receipt applies, a native server tool (D2) or a signature repair. ${LEAD_LATER}: every request carries the chat's instruction text in its system section (the generated chats' instructions are known to the model).`,
    limits:
      "Beyond the instruction text, the system prompt and the tools section are L1's. The tool result content is the content the turn sent, read from its next request.",
  },
  histories: generated(
    [
      "parallel calls after text",
      "a thrown tool error",
      "a tool that returns undefined",
      "a run of no-progress polls",
      "an empty reply, then a user row",
      "MCP Apps context",
      "a Stop, then a user message",
      "tool media",
      "a resume that adds no block, then a user row",
      "a row that arrives while the request is built",
      "a /workflow command between turns",
    ],
    [
      "parallel calls after text (F2)",
      "a thrown tool error (F3)",
      "a tool that returns undefined (F7)",
      "a run of no-progress polls (F4)",
      "an empty reply, then a user row (F11)",
      "MCP Apps context (F5)",
      "a Stop, then a user message",
      "a row over 1 MB, and tool media",
      "a model echo of a quoted label (F13)",
      "an empty reply to a resume, then a user row (F16)",
      "a provider error on a resume, then a user row (F16)",
      "a monitor wake while the request is built",
      "a monitor wake while a stopped turn's request is built",
      "a /workflow command between turns",
      "a /workflow command before a resume",
    ]
  ),
  ...shared,
  model: owedConversations,
  check: (plan, observations, owed) => {
    const system = checkSystemSections(plan, observations);
    return system === pass ? checkRebuilds(plan, observations, owed, L3) : system;
  },
  calibrations: [
    {
      name: "a request with an empty system section",
      law: L3,
      history: { constructed: "a model echo of a quoted label (F13)" },
      corrupt: (trace) => editBody(trace, 1, 0, (body) => ({ ...body, system: [] })),
    },
    {
      name: "a step that opens with a call merged into the step before",
      law: L3,
      history: { constructed: "a model echo of a quoted label (F13)" },
      corrupt: (trace) => editBody(trace, 1, 0, mergedSteps),
    },
  ],
});

oracleProperty({
  id: "request-byte-parity-reload",
  owns: [
    "src/node/services/messagePipeline.ts#prepareMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#assemblePromptPayload",
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeTextPart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#withoutItemIds",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#completedToolPart",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
  ],
  law: {
    statement:
      "For every chat.jsonl, the request built by the live HistoryService and the request built by a fresh HistoryService over the same files (a reload) are the same, at every turn's start.",
    authority: `L1's rule covers a reload as a boundary (anthropicThinkingReplay.ts: "the next turn's rebuild sends the bytes the turn sent"); mcpModelOutput.ts marks MCP parts by envelope object identity, so a fresh read must mark them again. ${DECISION}.`,
    limits:
      "A reload in a new process is not run: the fresh HistoryService shares the process's module state.",
  },
  histories: generated(
    ["an MCP call without a server identity", "an MCP part with a NUL", "an MCP image"],
    ["an MCP call without a server identity (F9)", "an MCP part with a NUL (F10)"]
  ),
  ...shared,
  model: () => null,
  check: checkReload,
  calibrations: [
    {
      name: "an MCP mark populated only from the live stream",
      law: L4,
      history: { constructed: "an MCP call without a server identity (F9)" },
      corrupt: (trace) =>
        editBuild(trace, 1, (build) => ({
          ...build,
          reload: JSON.parse(
            JSON.stringify(build.reload).replaceAll("page body", "page body (unmarked)")
          ) as unknown,
        })),
    },
  ],
});

const CONTEXT_STATE_NAMES = Object.keys(CONTEXT_STATES);

oracleProperty({
  id: "request-byte-parity-context-place",
  owns: [
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#requestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
  ],
  law: {
    statement:
      "For every chat, the MCP Apps context rides on the user row it first rode on while it is unchanged; when it changes (or first appears on a resume), it leaves its old place and rides before the newest request (or the request a partial answers).",
    authority: `${DECISION}: MCP Apps context stays on the user row it first rode on (D4). ${LEAD}: a changed context, or one that first appears on a resume, leaves its old place and rides before the newest request or the request a partial answers (turnContextAssembler.ts: "it goes before the user request that partial answers").`,
    limits:
      "Each turn's first request is compared; the turn's later requests extend it (L2). The context's hash on its row is not compared, only where the context rides. Rows that arrive while a request is built and `/workflow` rows are not generated here, so the newest request is the turn's own user row.",
  },
  histories: {
    arbitrary: contextChatArbitrary,
    runs: RUNS,
    fixedSeeds: [24],
    bases: 1,
    states: CONTEXT_STATE_NAMES,
    constructed: constructedFor(
      Object.keys(CONTEXT_CONSTRUCTED),
      CONTEXT_STATE_NAMES,
      CONTEXT_CONSTRUCTED
    ),
  },
  ...shared,
  reached: (plan: ChatPlan) =>
    Object.entries(CONTEXT_STATES).flatMap(([name, entered]) => (entered(plan) ? [name] : [])),
  model: owedContextPlaces,
  check: checkContextPlaces,
  calibrations: [
    {
      name: "a changed context left on the row it first rode on",
      law: L6,
      history: { constructed: "the map zooms in at the next message" },
      corrupt: (trace) => editBody(trace, 1, 0, movedContext("first")),
    },
    {
      name: "an unchanged context moved to the newest row",
      law: L6,
      history: { constructed: "the map stays at one zoom" },
      corrupt: (trace) => editBody(trace, 1, 0, movedContext("last")),
    },
  ],
});

oracleProperty({
  id: "request-byte-parity-no-throw",
  owns: [
    "src/node/services/messagePipeline.ts#prepareMessagesForProvider",
    "src/node/services/turnContextAssembler.ts#assemblePromptPayload",
    "src/node/services/turnContextAssembler.ts#insertRequestContextMessage",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
    "src/browser/utils/messages/modelMessageTransform.ts#addInterruptedSentinel",
    "src/node/services/turnEngine/StepPreparation.ts#transformStepMessages",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#neutralizeTextPart",
    "src/node/utils/messages/neutralizeAgentEnvelopeLookalikesForProvider.ts#withoutItemIds",
    "src/node/services/mcpModelOutput.ts#prepareMcpReplay",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/services/turnEngine/StepApply.ts#turnReplayOffAfterServerTool",
    "src/node/services/turnEngine/StepApply.ts#moveAnthropicThinkingReplayPoint",
    "src/node/services/turnEngine/StepApply.ts#completedToolPart",
    "src/common/utils/tools/toolPayloadDepth.ts#boundToolPayloadDepth",
    "src/node/services/historyScanner.ts#isReadableHistoryMessage",
  ],
  law: {
    statement:
      "For every history StreamManager can write, partial rows from a Stop or a provider error included, and for such a history in a chat.jsonl that starts with rows edited by hand, building the next request returns, and the turn starts; and an MCP result Xum cannot read, whether persisted or held by the live turn (a missing output, or output that is not MCP content), reaches the request in its JSON form (JSON null for a missing output), as does an ordinary call's result under an MCP tool's name.",
    authority: `AGENTS.md: invalid persisted state is "never allowed to brick a workspace or reach a provider request"; AGENTS.md (Design judgment, "Self-healing"): invalid persisted state "is sanitized or filtered at load/request time". ${DECISION}. ${LEAD}: a guard that only a row edited by hand can trip stays, and one such history is generated. ${LEAD_LATER}: the sanitized form of an MCP result Xum cannot read is the JSON form an ordinary call's result takes, JSON null for a missing output (approved clause), and the clause covers a result held by the live turn as well as a persisted one.`,
    limits:
      "The rows edited by hand are two shapes: a readable user row and its assistant reply without metadata, and an assistant row of one step whose MCP result Xum cannot read (a content part that is not an object) beside an ordinary call under the same MCP tool's name. Their outputs are objects: an ordinary call's string result is sent as text, an MCP call's as quoted JSON. A chat.jsonl part without output makes its row unreadable, and every history read drops the row (history-load oracle, \"history-load-rows\": a row's \"parts passing the parts schema\"), so the missing output judged is the live turn's: a refusal fallback builds its request from the engine's copy of the turn's parts, generated after an MCP tool whose result is undefined. The step request the model refused carries the SDK's in-turn conversion and is not judged; continuous compaction, the other build from a turn's live parts, is not generated. Only those results' content is compared. Other corrupt rows (corrupted metadata values, older row shapes) belong to the history-load oracle.",
  },
  histories: {
    ...generated(
      [
        "a tool output too deep",
        "a Stop inside a thinking block",
        "a provider error, then a retry",
        "a tool that returns undefined",
        "rows edited by hand",
        "MCP results Xum cannot read",
        "an MCP result without output, then a refused step",
      ],
      [
        "a tool output too deep (F8)",
        "a Stop inside a thinking block",
        "a provider error, then a retry",
        "a tool that returns undefined (F7)",
        "an exchange edited by hand, without metadata",
        "MCP results Xum cannot read",
        "MCP results Xum cannot read, on OpenAI",
        "an MCP result without output, then a refused step",
        "an MCP result without output, then a refused step, on OpenAI",
      ]
    ),
    arbitrary: handEditedChatArbitrary,
  },
  ...shared,
  model: () => null,
  check: checkNoThrow,
  calibrations: [
    {
      name: "a depth bound that throws past its limit",
      law: L5,
      history: { constructed: "a tool output too deep (F8)" },
      corrupt: (trace) =>
        editBuild(trace, 1, (build) => ({
          ...build,
          live: { threw: "RangeError: JSON nesting too deep" },
        })),
    },
    // The text form of an object output: the SDK sends the object itself as the content.
    {
      name: "an unreadable MCP result whose object output is sent as text",
      law: L5,
      history: { constructed: "MCP results Xum cannot read" },
      corrupt: (trace) =>
        editEveryBody(
          trace,
          editedResult("edited_mcp_unreadable", (block) => ({
            ...block,
            content: { content: [null] },
          }))
        ),
    },
    // A JSON output without a value: JSON.stringify(undefined) writes no content at all.
    {
      name: "a missing output sent with no value",
      law: L5,
      history: { constructed: "an MCP result without output, then a refused step" },
      corrupt: (trace) =>
        editEveryBody(
          trace,
          editedResult(REFUSED_TURN_CALL, ({ content: _content, ...block }) => block)
        ),
    },
  ],
});

oracleProperty({
  id: "request-byte-parity-record-writes",
  owns: [
    "src/node/services/historyRowRecords.ts#recordOnHistoryRow",
    "src/node/services/turnContextAssembler.ts#persistRequestContextAnchor",
    "src/node/services/turnContextAssembler.ts#persistInterruptedSentinelMarks",
  ],
  law: {
    statement:
      "For every chat and every turn, each chat.jsonl write the turn's request records make (the MCP Apps context anchor, the [CONTINUE] marks) changes the row it writes: a request whose records every row already holds writes nothing.",
    authority: `historyRowRecords.ts: "A row that holds every record already costs no chat.jsonl write: callers record what each request sent, and most requests repeat the records an earlier one wrote". ${LEAD_LATER}: a rebuild that changes no row writes nothing to chat.jsonl (approved law).`,
    limits:
      "Only request-record writes are observed: the turn's partial writes, its commit and the rows it appends are not. A write chat.jsonl refuses is not generated.",
  },
  histories: generated(
    ["MCP Apps context", "a Stop, then a user message", "a Stop, then a resume"],
    ["MCP Apps context (F5)", "a Stop, then a user message", "a Stop, then a resume chain"]
  ),
  ...shared,
  model: () => null,
  check: checkRecordWrites,
  calibrations: [
    {
      name: "a second, unchanged write of a recorded row",
      law: L7,
      history: { constructed: "MCP Apps context (F5)" },
      corrupt: (trace) => rewriteUnchanged(trace, 0),
    },
  ],
});

const LEGACY_REQUIRED = [
  "an older row without step boundaries",
  "an older receipt without its point",
  "an older top-level signature",
];

oracleProperty({
  id: "request-byte-parity-legacy-rows",
  owns: [
    "src/node/utils/messages/insertStepStartPartsForSdk.ts#insertStepStartPartsForSdk",
    "src/node/utils/messages/anthropicThinkingReplay.ts#planAnthropicThinkingStrip",
    "src/node/utils/messages/reasoningProviderOptions.ts#attachReasoningReplayMetadata",
  ],
  law: {
    statement:
      "For every chat whose chat.jsonl starts with an exchange an older Xum wrote (an assistant row without step boundaries, a thinking-strip receipt without its point, a thinking signature in the reasoning part's own field), building each request returns and the turn starts (L5), the next request repeats the last (L1), and each rebuild shows the same conversation (L3), with that exchange as the older Xum rebuilt it: a step ends after each answered call, the older receipt strips the whole segment's thinking until a newer receipt follows it, and the older signature replays its thinking.",
    authority: `AGENTS.md: "critical flows must allow upgrade↔downgrade without friction"; insertStepStartPartsForSdk.ts: "A row without indices ... splits where a step must have ended (see legacyStepStarts)"; anthropicThinkingReplay.ts: "Before this point existed, a receipt stripped the whole segment"; reasoningProviderOptions.ts: "plus the legacy top-level \`signature\` field from old histories". ${LEAD_LATER}: rows an older Xum wrote are judged, by L1, L3 and L5.`,
    limits:
      "The older exchange is generated at the start of chat.jsonl, on Anthropic with thinking only: an older receipt and an older signature bind Anthropic thinking alone, and the step split is one function on every wire. While the older receipt is the segment's latest, L1 and L3 owe each rebuild without any thinking.",
  },
  histories: {
    arbitrary: legacyChatArbitrary,
    runs: RUNS,
    fixedSeeds: [24],
    bases: 1,
    ...statesFor(LEGACY_REQUIRED),
    constructed: constructedFor(
      Object.keys(LEGACY_CONSTRUCTED),
      LEGACY_REQUIRED,
      LEGACY_CONSTRUCTED
    ),
  },
  ...shared,
  model: (plan, observations): LegacyOwed => ({
    repeats: owedRepeats(plan, observations),
    conversations: owedConversations(plan, observations),
  }),
  check: checkLegacyRows,
  calibrations: [
    {
      name: "a build that throws on an older row",
      law: L5,
      history: { constructed: "an older row without step boundaries" },
      corrupt: (trace) =>
        editBuild(trace, 0, (build) => ({ ...build, live: { threw: "TypeError: no parts" } })),
    },
    {
      name: "a rebuild that drops an older row's result",
      law: L1,
      history: { constructed: "an older row without step boundaries" },
      corrupt: (trace) => editBody(trace, 1, 0, withoutResult("legacy_call_0")),
    },
    {
      name: "a rebuild that keeps thinking under an older receipt",
      law: L1,
      history: { constructed: "an older receipt without its point" },
      corrupt: (trace) => editBody(trace, 1, 0, withFirstThinking),
    },
    {
      name: "every request without the older signature's thinking",
      law: L3,
      history: { constructed: "an older top-level signature" },
      corrupt: (trace) => editEveryBody(trace, withoutSignedThinking("legacy-signature")),
    },
  ],
});
