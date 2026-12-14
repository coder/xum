/**
 * This oracle owns the turn-end TODO nudge's promise: a stream that wrote the TODO list earns the
 * nudge only while an open item gives no wait reason. It is checked on what `needsTodoTurnEndNudge`
 * returns for an ending stream and its saved todos.json, and on the user-turn gate before it. It
 * owns those functions of `todoTurnEndNudge.ts`, with the list read and the wait-reason predicate
 * they call.
 *
 * ```ts
 * needsTodoTurnEndNudge(a write, [{ "Add tests", pending }]) // → true
 * needsTodoTurnEndNudge(a write, [{ "Add tests", pending, waitingOn: "CI" }]) // → false
 * needsTodoTurnEndNudge(a write, [{ "Merge the PR (WAITS on CI)", pending }]) // → false
 * needsTodoTurnEndNudge(a write, [{ "Merge after review", pending }]) // → true
 * needsTodoTurnEndNudge(a refused todo_write, [{ "Add tests", pending }]) // → false
 * needsTodoTurnEndNudge(an old code_execution's todo_write, [{ "Add tests", pending }]) // → false
 * needsTodoTurnEndNudge(a bash-only reply that ran no bash call) // → false, no side-log read
 * streamStartedByUserMessage({ automatic: true, synthetic: true }) // → false: a machine wake
 * ```
 *
 * Why does "Retry until the test passes" get no nudge while "Merge after review" gets one? The
 * text clause is the rule the backtest measured, R8's: a text gives a wait reason when it contains
 * one of R8's wait phrases as whole words, in any case. "until" is one; "after" counts only with
 * one of its tails ("after the", "after ci", "after #123"), and "awaits" holds "waits" only inside
 * a longer word.
 *
 * Three parts make the behavior. The write: a todo_write of the ending stream whose result reports
 * success, as a part of the message or, in a bash-only turn, as a `xum tool` call that one of this
 * message's bash calls made; how that bash call itself ended does not matter, since the list was
 * written. A todo_write nested in a code_execution part, which only builds before #8671 saved, is
 * no write. The side log holds every turn's bridged calls, so a bash call of an earlier message
 * with the same id is not this stream's. The saved list: the entries of todos.json that are todo
 * items (an object with string content and a known status); any other entry is skipped, and a
 * missing, unparsable or non-list file is no list (AGENTS.md: invalid persisted state is filtered
 * at load). The wait reason: an open item gives one when its `waitingOn` is a non-blank string,
 * or when its text holds a wait phrase: a word is a run of ASCII letters, digits and underscores, a
 * phrase's words appear in order with exactly its spacing between them, and case does not matter.
 * Absent, null, blank or non-string `waitingOn` records no reason.
 *
 * "The nudge rule": for every ending stream and saved list, the nudge is owed exactly when the
 * stream made a write and the list has an open item that gives no wait reason. "A recorded reason
 * never nudges": for every list, dropping the open items whose `waitingOn` is non-blank leaves the
 * answer unchanged. "An unsuccessful write is no write": dropping the stream's refused, failed and
 * interrupted todo_write calls leaves the answer unchanged. "A stream without a bash call reads no
 * side log": such a stream has no `xum tool` call of its own, and the side log is the workspace's
 * whole journal. "The user-turn gate": only a manual, non-synthetic send starts a user turn, an
 * automatic resume that is not a retry is a machine wake, and a retry or a manual resume keeps the
 * turn's origin (#7503). A broken law shows as a nudge that only makes the agent restate a wait, or
 * a stale list nobody is asked to update.
 *
 * The model reads labels for each `waitingOn` value (a recorded reason or not), entry shape (an
 * item or not) and file (a list or not). It reads an item's text with its own word splitter and
 * R8's phrase list, never with R8's regex. The grammar builds each text from a base agents wrote,
 * an R8 phrase or a near miss of one (inside a longer word, or a head word with another tail)
 * placed at the start, after the first word or at the end, the punctuation around it, and a letter
 * case; reach states hold the model's reading to how a text was built. Constructed histories make
 * every R8 phrase one item's only reason in a list where each open item has one, and every near
 * miss the only open item without one. Histories draw flat or bash-only streams of up to four
 * calls (a todo_write, another tool, a plain bash call or attach_file; succeeded, refused, failed
 * or interrupted; a flat turn's call may sit in an old code_execution part, and a call may share
 * the previous code_execution part or bash call; a bash call succeeded, failed or was
 * interrupted), side-log records of an earlier message on this stream's bash ids or others, and a
 * file of up to five entries. The driver writes the file's bytes to a memory SessionFiles, passes
 * a side-log reader only in a bash-only turn (as AgentSession does), and records the answer for
 * the stream, the reader's calls, and the answers for the variants the relations compare.
 *
 * Limits. The text clause is lexical, so work that holds a wait phrase reads as a wait and a wait
 * in other words reads as work; the nudge rule's limits give the cost the backtest measured. Texts
 * are ASCII, and inside a phrase only R8's own spacing is generated. A flat turn's bash calls are
 * not read for bridged calls: AgentSession passes the side log only in a bash-only turn. The
 * prompt text and "at most once per user turn" are AgentSession's.
 */

import * as path from "node:path";
import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type GeneratedHistories,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import type { BridgeCallRecord, CompletedMessagePart } from "@/common/types/stream";
import { bridgeCallsByBashCall } from "@/common/utils/tools/bridgeCalls";
import {
  needsTodoTurnEndNudge,
  resumedStreamStartedByUserMessage,
  streamStartedByUserMessage,
} from "@/node/services/agentNotifications/todoTurnEndNudge";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesMemory } from "@/node/services/sessionFiles/memorySessionFiles.testHarness";

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14 (Option C): do not nudge when every open item gives a wait reason, in its text or in the todo field waitingOn; blank or absent waitingOn records no reason";
const BACKTEST =
  "scripts/todo-nudge-audit.ts rule R8, the rule the decision adopted, so its wait phrases are the text clause: on a held-out host it dropped 16 of 88 nudges and lost no nudge that closed an item";
const MISREADS =
  'The text clause is lexical, so it misreads two kinds of item: work whose text holds a wait phrase reads as a wait ("Retry until the test passes", "Add a file watcher for config changes"), and a wait in words R8 lacks reads as work ("Merge after review", "Ship when the user approves"). The backtest measured that cost: on a held-out host the rule dropped 16 of 88 nudges and lost none that closed an item.';
const GATES =
  '#6720 (191a5cfe447): the nudge needs a successful todo_write in the ending stream: "A refused or failed call does not count." #8554 (bd85a3b51b9): a bash-only turn runs todo_write through `xum tool` in a bash call, and Xum\'s nudges read those calls from the side log';
const NO_CODE_EXECUTION =
  '#8671 (4c047c37479, Thomas Kosiewski, GitHub ThomasK33, 2026-12-14) removed Programmatic Tool Calling and with it the nudge\'s count of todo_write calls nested in code_execution: "Old histories with `code_execution` calls (including nested calls) load, render as a finished generic tool call"';
const USER_TURNS =
  "#7503 (adb10f53e33, send the turn-end TODO nudge only after user turns): only a message the user sent starts a user turn; machine wakes, goal continuations and compaction requests do not";

// ---------------------------------------------------------------------------------------------
// Fixtures: R8's wait phrases, the texts agents write, and the values the model labels.
// ---------------------------------------------------------------------------------------------

/**
 * R8's wait phrases, one string each, as scripts/todo-nudge-audit.ts matched them in the backtest.
 * "after #" is "after" and the # that starts an issue or PR number ("after #123").
 */
const WAIT_PHRASES = [
  "wait",
  "waits",
  "waiting",
  "blocked",
  "until",
  "once",
  "on resume",
  "after the",
  "after your",
  "after it",
  "after ci",
  "after codex",
  "after merge",
  "after #",
  "need your",
  "needs your",
  "need the user",
  "needs the user",
  "your go-ahead",
  "your choice",
  "your answer",
  "your approval",
  "watcher",
] as const;

/**
 * Open-item texts as agents write them in nudged lists. The first WORK_BASES hold no R8 phrase
 * (the last two of those wait on something, in other words). The rule reads the rest as waits,
 * the last two although they name work.
 */
const BASE_TEXTS = [
  "Add tests",
  "Report the result",
  "Fix the lint errors",
  "Update the docs",
  "Merge after review",
  "Ship when the user approves",
  "Merge the PR (waits on CI)",
  "Implement the chosen design, waiting for your choice of Option A",
  "Release 1.4: blocked until #123 merges",
  "Land the stack after Codex approves",
  "Retry until the test passes",
  "Add a file watcher for config changes",
] as const;
const WORK_BASES = 6;

/** What the grammar places in a base text: nothing, an R8 phrase, or a near miss of one. */
const INSERTIONS: readonly { kind: InsertionKind; text: string }[] = [
  { kind: "nothing", text: "" },
  // "after #" takes the issue number that completes it.
  ...WAIT_PHRASES.map((phrase) => ({
    kind: "a wait phrase" as const,
    text: phrase.endsWith("#") ? `${phrase}123` : phrase,
  })),
  // A phrase that a letter, digit or underscore touches, so it is not a whole word.
  ...["awaits", "waiter", "nonce", "unblocked", "watchers", "waitForIdle", "wait_for_ci"].map(
    (text) => ({ kind: "inside a word" as const, text })
  ),
  // A phrase's head word with another tail, a longer one, or none ("after #" with no number).
  ...[
    "after review",
    "after merges",
    "after them",
    "after #",
    "needs tests",
    "need a review",
    "your call",
    "your choices",
    "on retry",
    "on resumes",
  ].map((text) => ({ kind: "a head word" as const, text })),
];
type InsertionKind = "nothing" | "a wait phrase" | "inside a word" | "a head word";

const POSITIONS = ["start", "after the first word", "end"] as const;
/** As written (R8's phrases are lower case), Title Case, upper, lower, and alternating case. */
const LETTER_CASES: readonly ((text: string) => string)[] = [
  (text) => text,
  (text) =>
    text
      .split(" ")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" "),
  (text) => text.toUpperCase(),
  (text) => text.toLowerCase(),
  (text) =>
    [...text].map((char, index) => (index % 2 ? char.toUpperCase() : char.toLowerCase())).join(""),
];
/** The punctuation around a placed insertion. */
const WRAPS = [
  ["", ""],
  ["(", ")"],
  ["", ":"],
  ["", ","],
  ['"', '"'],
  ["[", "]."],
  ["", "'s"],
] as const;

/** A `waitingOn` value as todos.json holds it, and whether it records a reason. */
interface WaitingOnValue {
  /** Absent: the entry has no `waitingOn` key, as every file an older build wrote. */
  value: { absent: true } | { written: unknown };
  recorded: boolean;
}
const WAITING_ON: readonly WaitingOnValue[] = [
  { value: { absent: true }, recorded: false },
  { value: { absent: true }, recorded: false },
  { value: { written: null }, recorded: false },
  { value: { written: "" }, recorded: false },
  { value: { written: "   " }, recorded: false },
  { value: { written: "CI" }, recorded: true },
  { value: { written: "your choice of Option A" }, recorded: true },
  { value: { written: " the merge queue " }, recorded: true },
  { value: { written: 42 }, recorded: false },
  { value: { written: { reason: "CI" } }, recorded: false },
  { value: { written: true }, recorded: false },
];

/** Entries of todos.json that are not todo items: a hand edit, a partial write, another build. */
const MALFORMED_ENTRIES: readonly unknown[] = [
  null,
  "Add tests",
  { content: 5, status: "pending" },
  { content: "Add tests", status: "done" },
  { content: "Add tests" },
  { status: "pending", waitingOn: "CI" },
  ["Add tests", "pending"],
];

const STATUSES = ["pending", "in_progress", "completed"] as const;
type Status = (typeof STATUSES)[number];

// ---------------------------------------------------------------------------------------------
// Histories.
// ---------------------------------------------------------------------------------------------

const OUTCOMES = ["succeeded", "refused", "failed", "interrupted"] as const;
type Outcome = (typeof OUTCOMES)[number];
/**
 * todo_write; another tool (bridged in a bash-only turn); a bash call that runs no `xum tool`
 * (another nested call in an old code_execution part); an attach_file part, which a bash-only turn
 * has too.
 */
const TOOLS = ["todo_write", "other", "plain", "attach"] as const;
type Tool = (typeof TOOLS)[number];
/** How a bash call ended: its bridged calls keep their own results. */
const CONTAINER_OUTCOMES = ["succeeded", "failed", "interrupted"] as const;
type ContainerOutcome = (typeof CONTAINER_OUTCOMES)[number];

interface CallHistory {
  tool: number;
  outcome: number;
  /** Flat turns: inside a code_execution part an older build saved, not a part of its own. */
  nested: boolean;
  /** Shares the previous call's code_execution part or bash call, when it has one. */
  joins: boolean;
  /** How the bash call this call opens ends (a flat bash call: how it ends). */
  container: number;
}

interface EntryHistory {
  /** 0 to 5: a todo item; more: MALFORMED_ENTRIES[shape - 6]. */
  shape: number;
  status: number;
  text: TextHistory;
  waitingOn: number;
}

/** An item's text: a base, an insertion placed at a position with punctuation, in a letter case. */
interface TextHistory {
  base: number;
  insert: number;
  position: number;
  letterCase: number;
  wrap: number;
}

interface NudgeHistory {
  bashOnly: boolean;
  calls: CallHistory[];
  /** Bash ids of an earlier message's successful bridged todo_writes in the side log. */
  earlier: number[];
  /** 0 to 2: a list; 3: no file; 4: a truncated write; 5: an object around the list. */
  file: number;
  entries: EntryHistory[];
}

const ITEM_SHAPES = 6;
const MAX_CALLS = 4;
const MAX_ENTRIES = 5;
const FILE_KINDS = ["list", "list", "list", "missing", "truncated", "wrapped"] as const;

const callArb: fc.Arbitrary<CallHistory> = fc.record({
  tool: fc.nat({ max: TOOLS.length - 1 }),
  outcome: fc.nat({ max: OUTCOMES.length - 1 }),
  nested: fc.boolean(),
  joins: fc.boolean(),
  container: fc.nat({ max: CONTAINER_OUTCOMES.length - 1 }),
});
const entryArb: fc.Arbitrary<EntryHistory> = fc.record({
  shape: fc.nat({ max: ITEM_SHAPES + MALFORMED_ENTRIES.length - 1 }),
  status: fc.nat({ max: STATUSES.length - 1 }),
  text: fc.record({
    base: fc.nat({ max: BASE_TEXTS.length - 1 }),
    insert: fc.nat({ max: INSERTIONS.length - 1 }),
    position: fc.nat({ max: POSITIONS.length - 1 }),
    letterCase: fc.nat({ max: LETTER_CASES.length - 1 }),
    wrap: fc.nat({ max: WRAPS.length - 1 }),
  }),
  waitingOn: fc.nat({ max: WAITING_ON.length - 1 }),
});
const historyArb: fc.Arbitrary<NudgeHistory> = fc.record({
  bashOnly: fc.boolean(),
  calls: fc.array(callArb, { maxLength: MAX_CALLS }),
  earlier: fc.array(fc.nat({ max: 2 }), { maxLength: 2 }),
  file: fc.nat({ max: FILE_KINDS.length - 1 }),
  entries: fc.array(entryArb, { maxLength: MAX_ENTRIES }),
});

// ---------------------------------------------------------------------------------------------
// The plan: the stream's calls and the saved file, with the labels the model reads.
// ---------------------------------------------------------------------------------------------

/**
 * Where a call ran: its own part, nested in a code_execution part that a build before #8671 saved,
 * or bridged from a bash call.
 */
type Carrier = "direct" | "nested" | "bridged";

interface PlannedCall {
  tool: Tool;
  outcome: Outcome;
  carrier: Carrier;
  joins: boolean;
  container: ContainerOutcome;
}

type PlannedEntry =
  | {
      kind: "item";
      status: Status;
      content: string;
      /** How the grammar built `content`, which reach reads. */
      text: TextHistory;
      waitingOn: WaitingOnValue;
    }
  | { kind: "malformed"; value: unknown };

interface NudgePlan {
  bashOnly: boolean;
  calls: PlannedCall[];
  earlier: number[];
  file: (typeof FILE_KINDS)[number];
  entries: PlannedEntry[];
}

/**
 * The legal streams: a bash-only turn has bash and attach_file, so each of its other calls runs
 * through `xum tool` in a bash call (or is a plain bash call); a flat turn's calls are parts or
 * nested in an old code_execution part, and its side log is never read, so earlier records do not
 * matter there.
 */
function resolve(history: NudgeHistory): NudgePlan {
  return {
    bashOnly: history.bashOnly,
    calls: history.calls.map((call) => ({
      tool: TOOLS[call.tool],
      outcome: OUTCOMES[call.outcome],
      carrier:
        TOOLS[call.tool] === "attach"
          ? "direct"
          : history.bashOnly
            ? "bridged"
            : call.nested
              ? "nested"
              : "direct",
      joins: call.joins,
      container: CONTAINER_OUTCOMES[call.container],
    })),
    earlier: history.earlier,
    file: FILE_KINDS[history.file],
    entries: history.entries.map((entry): PlannedEntry => {
      if (entry.shape >= ITEM_SHAPES) {
        return { kind: "malformed", value: MALFORMED_ENTRIES[entry.shape - ITEM_SHAPES] };
      }
      return {
        kind: "item",
        status: STATUSES[entry.status],
        content: textOf(entry.text),
        text: entry.text,
        waitingOn: WAITING_ON[entry.waitingOn],
      };
    }),
  };
}

/** The base text with the insertion placed and wrapped, in the letter case. */
function textOf(text: TextHistory): string {
  const base = BASE_TEXTS[text.base];
  const insertion = INSERTIONS[text.insert];
  const [open, close] = WRAPS[text.wrap];
  const wrapped = `${open}${insertion.text}${close}`;
  const firstWord = base.indexOf(" ");
  const placed =
    insertion.kind === "nothing"
      ? base
      : POSITIONS[text.position] === "start"
        ? `${wrapped} ${base}`
        : POSITIONS[text.position] === "end"
          ? `${base} ${wrapped}`
          : `${base.slice(0, firstWord)} ${wrapped}${base.slice(firstWord)}`;
  return LETTER_CASES[text.letterCase](placed);
}

/**
 * For each call, the call that opened its code_execution part or bash call: itself when it opens
 * one, the previous call's opener when it shares that container (it asks to, and both have the
 * same carrier), or null for a part of its own. stream() builds the containers from it.
 */
function openers(plan: NudgePlan): (number | null)[] {
  const opened: (number | null)[] = [];
  plan.calls.forEach((planned, index) => {
    const shares = planned.joins && index > 0 && plan.calls[index - 1].carrier === planned.carrier;
    opened.push(planned.carrier === "direct" ? null : shares ? opened[index - 1] : index);
  });
  return opened;
}

/** How many bash calls the stream makes: stream() names them bash-0, bash-1, ... in order. */
const bashCallCount = (plan: NudgePlan) =>
  openers(plan).filter(
    (opener, index) => opener === index && plan.calls[index].carrier === "bridged"
  ).length;

// ---------------------------------------------------------------------------------------------
// The model.
// ---------------------------------------------------------------------------------------------

type OpenItem = Extract<PlannedEntry, { kind: "item" }>;

/** The saved list's items: only a file that holds a list has any (AGENTS.md self-healing). */
function savedItems(plan: NudgePlan): OpenItem[] {
  if (plan.file !== "list") return [];
  return plan.entries.flatMap((entry) => (entry.kind === "item" ? [entry] : []));
}

const isOpen = (item: OpenItem) => item.status !== "completed";

/** R8 reads a word as a run of these characters; any other character separates words. */
const WORD_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";

/** A text's words and the separators around them: seps[k] precedes words[k], the last ends it. */
interface Words {
  words: string[];
  seps: string[];
}

function wordsOf(text: string): Words {
  const words: string[] = [];
  const seps = [""];
  for (const char of text) {
    const inSeparator = seps.length > words.length;
    if (WORD_CHARS.includes(char)) {
      if (inSeparator) words.push(char);
      else words[words.length - 1] += char;
    } else if (inSeparator) seps[seps.length - 1] += char;
    else seps.push(char);
  }
  if (seps.length === words.length) seps.push("");
  return { words, seps };
}

const PHRASE_WORDS = WAIT_PHRASES.map(wordsOf);

/**
 * Whether `text` holds `phrase` as whole words: the phrase's words in order, ignoring case, with
 * exactly the phrase's separators between them. A phrase that ends in punctuation ("after #")
 * holds only with a word right after it.
 */
function holds(text: Words, phrase: Words): boolean {
  const length = phrase.words.length;
  const tail = phrase.seps[length];
  return text.words.some(
    (_, start) =>
      start + length <= text.words.length &&
      phrase.words.every(
        (word, k) =>
          text.words[start + k].toLowerCase() === word.toLowerCase() &&
          (k === 0 || text.seps[start + k] === phrase.seps[k])
      ) &&
      (tail === "" || (text.seps[start + length] === tail && start + length < text.words.length))
  );
}

/** Option C's text clause: the text contains one of R8's wait phrases as whole words, in any case. */
function waitWording(content: string): boolean {
  const text = wordsOf(content);
  return PHRASE_WORDS.some((phrase) => holds(text, phrase));
}

/** Option C: an open item gives a wait reason in waitingOn or in its text. */
const givesWaitReason = (item: OpenItem) => item.waitingOn.recorded || waitWording(item.content);
/**
 * A write: the stream's own todo_write whose result reports success, as a part or bridged from a
 * bash call. A call nested in an old code_execution part is none (#8671).
 */
const wrote = (plan: NudgePlan) =>
  plan.calls.some(
    (call) =>
      call.tool === "todo_write" && call.outcome === "succeeded" && call.carrier !== "nested"
  );

/** A bash-only stream that ran a bash call: every call but attach_file runs in one. */
const ranBash = (plan: NudgePlan) =>
  plan.bashOnly && plan.calls.some((call) => call.carrier === "bridged");

interface Expected {
  nudge: boolean;
  /** Whether the check may read the side log: only a bash-only stream that ran a bash call. */
  mayReadSideLog: boolean;
}

function model(plan: NudgePlan): Expected {
  const unexplained = savedItems(plan).some((item) => isOpen(item) && !givesWaitReason(item));
  return {
    nudge: wrote(plan) && unexplained,
    mayReadSideLog: ranBash(plan),
  };
}

// ---------------------------------------------------------------------------------------------
// The variants the relations compare: the same stream or list with one kind of entry removed.
// ---------------------------------------------------------------------------------------------

/** The plan with the open items that record a reason in waitingOn dropped. */
const withoutRecordedReasons = (plan: NudgePlan): NudgePlan => ({
  ...plan,
  entries: plan.entries.filter(
    (entry) => entry.kind !== "item" || !(isOpen(entry) && entry.waitingOn.recorded)
  ),
});

/** The plan with the stream's refused, failed and interrupted todo_write calls dropped. */
const withoutUnsuccessfulWrites = (plan: NudgePlan): NudgePlan => ({
  ...plan,
  calls: plan.calls.filter((call) => call.tool !== "todo_write" || call.outcome === "succeeded"),
});

// ---------------------------------------------------------------------------------------------
// Reach.
// ---------------------------------------------------------------------------------------------

const STATES = [
  "no todo_write",
  "a direct write",
  "a bridged write",
  "only a nested todo_write succeeded",
  "two calls share one container",
  "only unsuccessful writes",
  "an earlier message's bridged write",
  "an open item without a reason",
  "every open item gives a reason",
  "a recorded reason alone",
  "wait wording alone",
  "a blank or non-string waitingOn",
  "only completed items",
  "a malformed entry",
  "no saved list",
  "a bash-only stream without a bash call",
  "a bridged write in a failed bash call",
  "a bridged write in an interrupted bash call",
  "a completed item with a blank waitingOn",
] as const;
type NudgeState = (typeof STATES)[number];

/** The state of a bridged write whose bash call did not succeed. */
const UNSUCCESSFUL_BASH = {
  failed: "a bridged write in a failed bash call",
  interrupted: "a bridged write in an interrupted bash call",
} as const satisfies Record<Exclude<ContainerOutcome, "succeeded">, NudgeState>;

/**
 * The states of an open item whose base text reads as work and that records no reason, by what the
 * grammar placed in it: a wait phrase it reads as one, or a near miss it reads as work. A
 * construction the model reads otherwise enters none, so the constructed histories hold the model
 * to how their texts were built. The nudge rule's histories require them; the others count them.
 */
const TEXT_STATES = [
  "a placed wait phrase is the only reason",
  "a wait phrase at the start",
  "a wait phrase after the first word",
  "a wait phrase at the end",
  "a wait phrase in another case",
  "a wait phrase next to punctuation",
  "a near miss inside a longer word",
  "a head word without its tail",
] as const;
type TextState = (typeof TEXT_STATES)[number];
const AT_POSITION = {
  start: "a wait phrase at the start",
  "after the first word": "a wait phrase after the first word",
  end: "a wait phrase at the end",
} as const satisfies Record<(typeof POSITIONS)[number], TextState>;

function textStates(item: OpenItem): TextState[] {
  if (item.waitingOn.recorded || waitWording(BASE_TEXTS[item.text.base])) return [];
  const insertion = INSERTIONS[item.text.insert];
  const waits = waitWording(item.content);
  if (insertion.kind === "inside a word") return waits ? [] : ["a near miss inside a longer word"];
  if (insertion.kind === "a head word") return waits ? [] : ["a head word without its tail"];
  if (insertion.kind === "nothing" || !waits) return [];
  return [
    "a placed wait phrase is the only reason",
    AT_POSITION[POSITIONS[item.text.position]],
    // R8's phrases are lower case, so a text without the phrase as written has it in another case.
    ...(item.content.includes(insertion.text) ? [] : ["a wait phrase in another case" as const]),
    ...(item.text.wrap === 0 ? [] : ["a wait phrase next to punctuation" as const]),
  ];
}

function reached(plan: NudgePlan): (NudgeState | TextState)[] {
  const items = savedItems(plan);
  const open = items.filter(isOpen);
  const writes = plan.calls.filter((call) => call.tool === "todo_write");
  const succeeded = writes.filter((call) => call.outcome === "succeeded");
  const states: (NudgeState | TextState)[] = [];
  if (writes.length === 0) states.push("no todo_write");
  for (const carrier of ["direct", "bridged"] as const) {
    if (succeeded.some((call) => call.carrier === carrier)) states.push(`a ${carrier} write`);
  }
  if (succeeded.length > 0 && succeeded.every((call) => call.carrier === "nested"))
    states.push("only a nested todo_write succeeded");
  if (openers(plan).some((opener, index) => opener !== null && opener !== index))
    states.push("two calls share one container");
  if (writes.length > 0 && succeeded.length === 0) states.push("only unsuccessful writes");
  // The side log keys a bridged call by message and bash id, so only a shared bash id tests it.
  if (plan.bashOnly && plan.earlier.some((bash) => bash < bashCallCount(plan)))
    states.push("an earlier message's bridged write");
  if (open.some((item) => !givesWaitReason(item))) states.push("an open item without a reason");
  if (open.length > 0 && open.every(givesWaitReason)) states.push("every open item gives a reason");
  if (open.some((item) => item.waitingOn.recorded && !waitWording(item.content)))
    states.push("a recorded reason alone");
  if (open.some((item) => waitWording(item.content) && !item.waitingOn.recorded))
    states.push("wait wording alone");
  if (open.some((item) => !item.waitingOn.recorded && "written" in item.waitingOn.value))
    states.push("a blank or non-string waitingOn");
  if (items.length > 0 && open.length === 0) states.push("only completed items");
  // A completed item that would give no reason if it were open: its waitingOn is a blank string.
  if (
    items.some(
      (item) =>
        !isOpen(item) &&
        !givesWaitReason(item) &&
        "written" in item.waitingOn.value &&
        typeof item.waitingOn.value.written === "string"
    )
  )
    states.push("a completed item with a blank waitingOn");
  if (plan.file === "list" && plan.entries.some((entry) => entry.kind === "malformed"))
    states.push("a malformed entry");
  if (plan.file !== "list") states.push("no saved list");
  if (plan.bashOnly && !ranBash(plan)) states.push("a bash-only stream without a bash call");
  const opened = openers(plan);
  plan.calls.forEach((planned, index) => {
    const opener = opened[index];
    if (planned.tool !== "todo_write" || planned.outcome !== "succeeded" || opener === null) return;
    const outcome = plan.calls[opener].container;
    if (planned.carrier !== "bridged" || outcome === "succeeded") return;
    const state = UNSUCCESSFUL_BASH[outcome];
    if (!states.includes(state)) states.push(state);
  });
  for (const state of open.flatMap(textStates)) if (!states.includes(state)) states.push(state);
  return states;
}

// ---------------------------------------------------------------------------------------------
// Constructed histories. Each puts its own calls and entries first; the base fills the rest.
// ---------------------------------------------------------------------------------------------

const call = (
  tool: Tool,
  outcome: Outcome,
  nested = false,
  joins = false,
  container: ContainerOutcome = "succeeded"
): CallHistory => ({
  tool: TOOLS.indexOf(tool),
  outcome: OUTCOMES.indexOf(outcome),
  nested,
  joins,
  container: CONTAINER_OUTCOMES.indexOf(container),
});
/** BASE_TEXTS[base] as written, with nothing placed in it. */
const plain = (base: number): TextHistory => ({
  base,
  insert: 0,
  position: 0,
  letterCase: 0,
  wrap: 0,
});
const item = (status: Status, text: TextHistory, waitingOn: number): EntryHistory => ({
  shape: 0,
  status: STATUSES.indexOf(status),
  text,
  waitingOn,
});
const MERGE_AFTER_REVIEW = BASE_TEXTS.indexOf("Merge after review");
const WHEN_THE_USER_APPROVES = BASE_TEXTS.indexOf("Ship when the user approves");
const WAITS_ON_CI = BASE_TEXTS.indexOf("Merge the PR (waits on CI)");
const BLOCKED_UNTIL = BASE_TEXTS.indexOf("Release 1.4: blocked until #123 merges");
const RETRY_UNTIL = BASE_TEXTS.indexOf("Retry until the test passes");
const FILE_WATCHER = BASE_TEXTS.indexOf("Add a file watcher for config changes");
const NO_REASON = 0;
const BLANK = 4;
const RECORDED = 5;
const NON_STRING = 8;
const LIST = 0;

const first = <T>(fixed: readonly T[], base: readonly T[], max: number): T[] =>
  [...fixed, ...base].slice(0, max);
/** The base's other calls, none of them a successful write (so the fixed calls decide). */
const noWrites = (base: NudgeHistory) =>
  base.calls.filter((entry) => !(entry.tool === 0 && entry.outcome === 0));
/** The base's entries that give a reason or are not open items, so the fixed entries decide. */
const explained = (base: NudgeHistory) =>
  base.entries.filter(
    (entry) =>
      entry.shape >= ITEM_SHAPES ||
      entry.status === 2 ||
      WAITING_ON[entry.waitingOn].recorded ||
      waitWording(textOf(entry.text))
  );

interface Construction {
  name: string;
  enters: readonly (NudgeState | TextState)[];
  build: (base: NudgeHistory) => NudgeHistory;
}

const CONSTRUCTED: readonly Construction[] = [
  {
    name: "a direct write leaves work open",
    enters: ["a direct write", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first([item("in_progress", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    // An old history's code_execution part whose script wrote the list: no write since #8671.
    name: "a todo_write nested in an old code_execution",
    enters: ["only a nested todo_write succeeded", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded", true)], noWrites(base), MAX_CALLS),
      file: LIST,
      entries: first([item("pending", plain(1), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    name: "a bridged write after a plain bash call",
    enters: ["a bridged write", "two calls share one container", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: true,
      calls: first(
        [call("plain", "succeeded"), call("todo_write", "succeeded", false, true)],
        base.calls,
        MAX_CALLS
      ),
      file: LIST,
      entries: first([item("pending", plain(2), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    // The side log's successful todo_write of an earlier message, on a bash id this stream uses.
    name: "an earlier message's write on a shared bash id",
    enters: [
      "an earlier message's bridged write",
      "no todo_write",
      "an open item without a reason",
    ],
    build: (base) => ({
      ...base,
      bashOnly: true,
      calls: [call("plain", "succeeded"), call("other", "succeeded")],
      earlier: [0, 1],
      file: LIST,
      entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    // A reply that attached a screenshot and ran no bash call: no `xum tool` call can be its.
    name: "a bash-only reply without a bash call",
    enters: [
      "a bash-only stream without a bash call",
      "no todo_write",
      "an open item without a reason",
    ],
    build: (base) => ({
      ...base,
      bashOnly: true,
      calls: [call("attach", "succeeded"), call("attach", "failed")],
      earlier: [0],
      file: LIST,
      entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    name: "every open item gives a reason",
    enters: [
      "a direct write",
      "every open item gives a reason",
      "a recorded reason alone",
      "wait wording alone",
    ],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first(
        [item("in_progress", plain(3), RECORDED), item("pending", plain(WAITS_ON_CI), NO_REASON)],
        explained(base),
        MAX_ENTRIES
      ),
    }),
  },
  {
    name: "a recorded reason is the only one",
    enters: ["a bridged write", "a recorded reason alone", "every open item gives a reason"],
    build: (base) => ({
      ...base,
      bashOnly: true,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first([item("pending", plain(0), RECORDED + 1)], explained(base), MAX_ENTRIES),
    }),
  },
  {
    name: "wait wording is the only reason",
    enters: ["a direct write", "wait wording alone", "every open item gives a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first([item("pending", plain(BLOCKED_UNTIL), BLANK)], explained(base), MAX_ENTRIES),
    }),
  },
  {
    name: "a blank waitingOn records no reason",
    enters: ["a direct write", "a blank or non-string waitingOn", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first(
        [item("pending", plain(MERGE_AFTER_REVIEW), BLANK)],
        explained(base),
        MAX_ENTRIES
      ),
    }),
  },
  {
    name: "a non-string waitingOn records no reason",
    enters: ["a direct write", "a blank or non-string waitingOn", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first(
        [item("in_progress", plain(WHEN_THE_USER_APPROVES), NON_STRING)],
        explained(base),
        MAX_ENTRIES
      ),
    }),
  },
  {
    name: "only unsuccessful writes",
    enters: ["only unsuccessful writes", "an open item without a reason"],
    build: (base) => ({
      ...base,
      calls: first(
        [
          call("todo_write", "refused"),
          call("todo_write", "failed"),
          call("todo_write", "interrupted"),
        ],
        noWrites(base),
        MAX_CALLS
      ),
      file: LIST,
      entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    name: "a stream with no todo_write",
    enters: ["no todo_write", "an open item without a reason"],
    build: (base) => ({
      ...base,
      calls: base.calls.filter((entry) => entry.tool !== 0),
      file: LIST,
      entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  },
  {
    name: "a list with only completed items",
    enters: ["a direct write", "only completed items"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: [
        item("completed", plain(0), NO_REASON),
        item("completed", plain(WAITS_ON_CI), RECORDED),
      ],
    }),
  },
  {
    name: "malformed entries around an open item",
    enters: ["a malformed entry", "an open item without a reason"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: [
        { ...item("pending", plain(0), NO_REASON), shape: ITEM_SHAPES + 3 },
        { ...item("pending", plain(0), NO_REASON), shape: ITEM_SHAPES + 5 },
        item("pending", plain(2), NO_REASON),
      ],
    }),
  },
  {
    name: "malformed entries only",
    enters: ["a malformed entry"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: MALFORMED_ENTRIES.map((_, index) => ({
        ...item("pending", plain(0), NO_REASON),
        shape: ITEM_SHAPES + index,
      })).slice(0, MAX_ENTRIES),
    }),
  },
  ...([3, 4, 5] as const).map((file) => ({
    name: `no saved list (${FILE_KINDS[file]})`,
    enters: ["no saved list"] as const,
    build: (base: NudgeHistory): NudgeHistory => ({
      ...base,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file,
      entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
    }),
  })),
  // A write whose bash call failed or was interrupted after it: the list was still written. Each
  // history's write is the stream's only successful one.
  ...(["failed", "interrupted"] as const).map(
    (outcome): Construction => ({
      name: UNSUCCESSFUL_BASH[outcome],
      enters: ["a bridged write", UNSUCCESSFUL_BASH[outcome], "an open item without a reason"],
      build: (base: NudgeHistory): NudgeHistory => ({
        ...base,
        bashOnly: true,
        calls: first(
          [call("todo_write", "succeeded", false, false, outcome)],
          noWrites(base),
          MAX_CALLS
        ),
        file: LIST,
        entries: first([item("pending", plain(0), NO_REASON)], base.entries, MAX_ENTRIES),
      }),
    })
  ),
  {
    // The list read keeps a string waitingOn beside the status; a completed item stays closed.
    name: "a completed item with a blank waitingOn",
    enters: ["a direct write", "a completed item with a blank waitingOn"],
    build: (base) => ({
      ...base,
      bashOnly: false,
      calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
      file: LIST,
      entries: first([item("completed", plain(1), BLANK)], explained(base), MAX_ENTRIES),
    }),
  },
];

/**
 * WAIT_PHRASES[phrase] in a work text; position, letter case and punctuation vary with the phrase,
 * so the phrases of one list differ in all three and every list has each kind.
 */
const placedPhrase = (phrase: number): TextHistory => ({
  base: phrase % WORK_BASES,
  insert: 1 + phrase,
  position: phrase % POSITIONS.length,
  letterCase: phrase % LETTER_CASES.length,
  wrap: phrase % WRAPS.length,
});
const NEAR_MISSES = INSERTIONS.flatMap((insertion, insert) =>
  insertion.kind === "inside a word" || insertion.kind === "a head word" ? [insert] : []
);
const PHRASE_LISTS = WAIT_PHRASES.flatMap((_, phrase) =>
  phrase % MAX_ENTRIES === 0
    ? [WAIT_PHRASES.map((__, other) => other).slice(phrase, phrase + MAX_ENTRIES)]
    : []
);

/**
 * The wording's constructed histories: each R8 phrase as one list item's only reason, in lists
 * whose every open item has one, so a phrase the rule misses turns that list's answer into a
 * nudge; and each near miss as the one open item without a reason, so reading it as a wait turns
 * the answer into none. A near miss ends its text, plainly, so "after #" has no number after it.
 */
const WORDING_CONSTRUCTED: readonly Construction[] = [
  ...PHRASE_LISTS.map(
    (phrases): Construction => ({
      name: `the wait phrases ${phrases.map((phrase) => JSON.stringify(WAIT_PHRASES[phrase])).join(", ")} are the only reasons`,
      enters: ["every open item gives a reason", "wait wording alone", ...TEXT_STATES.slice(0, 6)],
      build: (base: NudgeHistory): NudgeHistory => ({
        ...base,
        calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
        file: LIST,
        entries: phrases.map((phrase) => ({
          shape: 0,
          status: phrase % 2,
          text: placedPhrase(phrase),
          waitingOn: NO_REASON,
        })),
      }),
    })
  ),
  ...NEAR_MISSES.map(
    (insert, index): Construction => ({
      name: `the near miss ${JSON.stringify(INSERTIONS[insert].text)} names work`,
      enters: [
        "an open item without a reason",
        INSERTIONS[insert].kind === "inside a word"
          ? "a near miss inside a longer word"
          : "a head word without its tail",
      ],
      build: (base: NudgeHistory): NudgeHistory => ({
        ...base,
        calls: first([call("todo_write", "succeeded")], base.calls, MAX_CALLS),
        file: LIST,
        entries: first(
          [
            {
              shape: 0,
              status: index % 2,
              text: {
                base: index % WORK_BASES,
                insert,
                position: POSITIONS.indexOf("end"),
                letterCase: index % LETTER_CASES.length,
                wrap: 0,
              },
              waitingOn: NO_REASON,
            },
          ],
          explained(base),
          MAX_ENTRIES
        ),
      }),
    })
  ),
];

/** A direct write and one open item with this text as written: the misreads the rule keeps. */
const witness = (base: number): NudgeHistory => ({
  bashOnly: false,
  calls: [call("todo_write", "succeeded")],
  earlier: [],
  file: LIST,
  entries: [item("pending", plain(base), NO_REASON)],
});

/**
 * Every property draws the same histories. The nudge rule also runs the wording's constructed
 * histories and the misreads it keeps, and requires their states; the others only count them.
 */
function nudgeHistories(wording = false): GeneratedHistories<NudgeHistory> {
  return {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [1],
    states: wording ? [...STATES, ...TEXT_STATES] : STATES,
    measured: wording ? [] : TEXT_STATES,
    constructed: wording ? [...CONSTRUCTED, ...WORDING_CONSTRUCTED] : CONSTRUCTED,
    fixed: wording
      ? [
          { name: "work that holds a wait phrase: a file watcher", history: witness(FILE_WATCHER) },
          { name: "work that holds a wait phrase: retry until", history: witness(RETRY_UNTIL) },
          { name: "a wait in words R8 lacks: after review", history: witness(MERGE_AFTER_REVIEW) },
          {
            name: "a wait in words R8 lacks: when the user approves",
            history: witness(WHEN_THE_USER_APPROVES),
          },
        ]
      : [],
  };
}

// ---------------------------------------------------------------------------------------------
// The driver: the file's bytes in a memory SessionFiles, the stream's parts, and the side log.
// ---------------------------------------------------------------------------------------------

const MESSAGE_ID = "msg-ending";
const EARLIER_MESSAGE_ID = "msg-earlier";
const SUCCESS = { success: true, count: 2 };
const REFUSAL = { success: false, error: "todo_write is disabled for this agent" };
const FAILURE = "Invalid todo order at index 1: completed tasks must appear before pending tasks";

const toolName = (tool: Tool, carrier: Carrier): string =>
  tool === "todo_write"
    ? "todo_write"
    : tool === "attach"
      ? "attach_file"
      : carrier === "bridged"
        ? "agent_skill_read"
        : carrier === "direct" && tool === "plain"
          ? "bash"
          : "file_read";

/** A call's state and output as a part or a nested call records it (bridged: see records). */
function result(outcome: Outcome): {
  state: NestedToolCall["state"];
  output?: unknown;
  failed?: boolean;
} {
  switch (outcome) {
    case "succeeded":
      return { state: "output-available", output: SUCCESS };
    case "refused":
      return { state: "output-available", output: REFUSAL };
    case "failed":
      return {
        state: "output-available",
        output: { success: false, error: FAILURE },
        failed: true,
      };
    case "interrupted":
      return { state: "input-available" };
  }
}

/** A bridged call's side-log result: the CLI's exit signal and what the tool returned. */
function bridgedResult(outcome: Outcome): BridgeCallRecord["result"] {
  switch (outcome) {
    case "succeeded":
      return { output: SUCCESS, ui_only: null, ok: true, ts: 2 };
    case "refused":
      return { output: REFUSAL, ui_only: null, ok: false, ts: 2 };
    case "failed":
      return { output: { error: FAILURE }, ui_only: null, ok: false, ts: 2 };
    case "interrupted":
      return null;
  }
}

const TODO_INPUT = { todos: [{ content: "Add tests", status: "pending" }] };

interface Stream {
  parts: CompletedMessagePart[];
  records: BridgeCallRecord[];
}

function record(
  messageId: string,
  bashId: string,
  callId: string,
  name: string,
  outcome: Outcome
): BridgeCallRecord {
  return {
    callId,
    messageId,
    parentToolCallId: bashId,
    toolName: name,
    input: TODO_INPUT,
    ts: 1,
    processId: null,
    work: null,
    result: bridgedResult(outcome),
  };
}

type ToolPart = Extract<CompletedMessagePart, { type: "dynamic-tool" }>;
type Shown = ReturnType<typeof result>;

const BASH_INPUT = { command: "make test", description: "test" };
/** A bash-only turn's bash call: its `xum tool` calls are in the side log, not in its result. */
const BRIDGING_BASH_INPUT = {
  command: "xum tool todo_write --json @todos.json && make test",
  description: "todos, then test",
};
/** A bash call's result as it ended: exit 0, a non-zero exit, or none after a Stop. */
const BASH_RESULTS: Record<ContainerOutcome, Shown> = {
  succeeded: { state: "output-available", output: { success: true, output: "", exitCode: 0 } },
  failed: {
    state: "output-available",
    output: {
      success: false,
      output: "",
      exitCode: 1,
      error: "Command exited with code 1",
      wall_duration_ms: 1,
    },
  },
  interrupted: { state: "input-available" },
};
/** A code_execution part as a build before #8671 saved it once its script returned. */
const CODE_EXECUTION_RESULT: Shown = { state: "output-available", output: { success: true } };

/** A tool part as `shown` leaves it: with its result (and the error text a failure sent), or none. */
function toolPart(toolCallId: string, toolName: string, input: unknown, shown: Shown): ToolPart {
  const part = { type: "dynamic-tool" as const, toolCallId, toolName, input };
  return shown.state === "output-available"
    ? {
        ...part,
        state: "output-available",
        output: shown.output,
        ...(shown.failed === true ? { errorText: FAILURE } : {}),
      }
    : { ...part, state: "input-available" };
}

/** The ending message's parts and the side log's records, built fresh from the plan. */
function stream(plan: NudgePlan): Stream {
  const parts: CompletedMessagePart[] = [];
  const records: BridgeCallRecord[] = plan.earlier.map((bash, index) =>
    record(
      EARLIER_MESSAGE_ID,
      `bash-${bash}`,
      `xumtool-earlier-${index}`,
      "todo_write",
      "succeeded"
    )
  );
  const containers = new Map<number, ToolPart>();
  let bashCalls = 0;
  const opened = openers(plan);
  plan.calls.forEach((planned, index) => {
    const name = toolName(planned.tool, planned.carrier);
    const opener = opened[index];
    if (opener === null) {
      parts.push(
        name === "bash"
          ? toolPart(`call-${index}`, name, BASH_INPUT, BASH_RESULTS[planned.container])
          : toolPart(`call-${index}`, name, TODO_INPUT, result(planned.outcome))
      );
      return;
    }
    let container = containers.get(opener);
    if (container === undefined) {
      container =
        planned.carrier === "nested"
          ? toolPart(`code-${index}`, "code_execution", { code: "" }, CODE_EXECUTION_RESULT)
          : toolPart(
              `bash-${bashCalls++}`,
              "bash",
              BRIDGING_BASH_INPUT,
              BASH_RESULTS[planned.container]
            );
      containers.set(opener, container);
      parts.push(container);
    }
    if (planned.carrier === "nested") {
      const nestedCall: NestedToolCall = {
        toolCallId: `nested-${index}`,
        toolName: name,
        input: TODO_INPUT,
        ...result(planned.outcome),
      };
      (container.nestedCalls ??= []).push(nestedCall);
    } else if (planned.tool !== "plain") {
      records.push(
        record(MESSAGE_ID, container.toolCallId, `xumtool-${index}`, name, planned.outcome)
      );
    }
  });
  parts.push({ type: "text", text: "Done." });
  return { parts, records };
}

/** The bytes todos.json holds for the plan's file, or null for no file. */
function fileText(plan: NudgePlan): string | null {
  const values = plan.entries.map((entry) => {
    if (entry.kind === "malformed") return entry.value;
    const waitingOn = entry.waitingOn.value;
    return {
      content: entry.content,
      status: entry.status,
      ...("written" in waitingOn ? { waitingOn: waitingOn.written } : {}),
    };
  });
  switch (plan.file) {
    case "list":
      return JSON.stringify(values, null, 2);
    case "missing":
      return null;
    case "truncated":
      return JSON.stringify(values).slice(0, -1);
    case "wrapped":
      return JSON.stringify({ todos: values });
  }
}

type Answer = { returned: boolean } | { threw: string };

const SESSIONS_DIR = "/sessions";

/**
 * needsTodoTurnEndNudge for one plan, in its own session directory of `files`. `reads` counts the
 * calls of the side-log reader.
 */
async function answer(
  plan: NudgePlan,
  files: ReturnType<typeof buildSessionFiles>,
  name: string,
  reads = { count: 0 }
): Promise<Answer> {
  const sessionDir = path.join(SESSIONS_DIR, name);
  try {
    await files.promises.mkdir(sessionDir, { recursive: true });
    const text = fileText(plan);
    // todos.json is the file name todo_write saves and every build reads (persisted state).
    if (text !== null) await files.promises.writeFile(path.join(sessionDir, "todos.json"), text);
    const built = stream(plan);
    const returned = await needsTodoTurnEndNudge({
      sessionDir,
      messageId: MESSAGE_ID,
      parts: built.parts,
      files,
      // AgentSession passes the side log only in a bash-only turn.
      ...(plan.bashOnly
        ? {
            readBridgedCalls: () => {
              reads.count += 1;
              return Promise.resolve(bridgeCallsByBashCall(built.records));
            },
          }
        : {}),
    });
    return { returned };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const CHECKPOINTS = {
  nudge: "nudge",
  withoutRecordedReasons: "nudge without recorded reasons",
  withoutUnsuccessfulWrites: "nudge without unsuccessful writes",
  sideLogReads: "side log reads",
} as const;

async function drive(
  plan: NudgePlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const files = buildSessionFiles(SessionFilesMemory);
  const reads = { count: 0 };
  observe(CHECKPOINTS.nudge, await answer(plan, files, "stream", reads));
  observe(CHECKPOINTS.sideLogReads, reads.count);
  observe(
    CHECKPOINTS.withoutRecordedReasons,
    await answer(withoutRecordedReasons(plan), files, "without-recorded-reasons")
  );
  observe(
    CHECKPOINTS.withoutUnsuccessfulWrites,
    await answer(withoutUnsuccessfulWrites(plan), files, "without-unsuccessful-writes")
  );
}

function observed(
  observations: readonly Observation[],
  checkpoint: string,
  law: string
): { value: boolean } | { failed: Verdict } {
  const outcome = observations.find((entry) => entry.checkpoint === checkpoint)?.value as
    | Answer
    | undefined;
  if (outcome === undefined)
    return { failed: violation(checkpoint, `the driver recorded no ${checkpoint}`, law) };
  if ("threw" in outcome)
    return { failed: violation(checkpoint, `production threw ${outcome.threw}`, law) };
  return { value: outcome.returned };
}

/** The trace with `checkpoint`'s answer replaced. */
const answering =
  (checkpoint: string, value: (plan: NudgePlan) => boolean) =>
  (trace: readonly Observation[], plan: NudgePlan): Observation[] =>
    trace.map((entry) =>
      entry.checkpoint === checkpoint ? { checkpoint, value: { returned: value(plan) } } : entry
    );

// ---------------------------------------------------------------------------------------------
// "the nudge rule"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "todo-turn-end-nudge-rule",
  owns: [
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#needsTodoTurnEndNudge",
    "src/node/services/todos/todoStorage.ts#readTodosForSessionDir",
    "src/common/utils/todoList.ts#todoItemGivesWaitReason",
  ],
  law: {
    statement:
      "For every ending stream and saved todos.json, needsTodoTurnEndNudge is true exactly when the stream made a successful todo_write (a part, or in a bash-only turn a `xum tool` call of one of this message's bash calls, however that bash call ended; a call nested in a code_execution part that an older build saved is none) and the saved list has an open item that gives no wait reason: its waitingOn is not a non-blank string, and its text contains none of R8's wait phrases as whole words, in any case.",
    authority: `${DECISION}. ${BACKTEST}. ${GATES}. ${NO_CODE_EXECUTION}. AGENTS.md: invalid persisted state is sanitized or filtered at load time.`,
    limits: `${MISREADS} Words are runs of ASCII letters, digits and underscores, and the texts are ASCII, so a phrase next to another letter ("äwait") is not generated. Inside a phrase only R8's own spacing is generated (single spaces, go-ahead's hyphen). A flat turn's bash calls are never read for bridged calls. A code_execution part takes one saved shape, a script that returned: no current build writes one. Entries and files outside the generated shapes (other JSON values, other malformed entries) are not generated.`,
  },
  histories: nudgeHistories(true),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "the nudge rule";
    const nudge = observed(observations, CHECKPOINTS.nudge, law);
    if ("failed" in nudge) return nudge.failed;
    return (
      differs(CHECKPOINTS.nudge, law, nudge.value, expected.nudge, "the nudge decision is wrong") ??
      pass
    );
  },
  calibrations: [
    {
      // The rule before Option C: any open item after a write earns the nudge.
      name: "every open item nudges",
      law: "the nudge rule",
      history: { constructed: "every open item gives a reason" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
    {
      name: "a bridged write missed",
      law: "the nudge rule",
      history: { constructed: "a bridged write after a plain bash call" },
      corrupt: answering(CHECKPOINTS.nudge, () => false),
    },
    {
      // The rule before #8671: a todo_write nested in code_execution wrote the list.
      name: "a nested todo_write counted",
      law: "the nudge rule",
      history: { constructed: "a todo_write nested in an old code_execution" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
    {
      // Reading only the bridged calls of a bash call that succeeded misses this write.
      name: "a failed bash call's write missed",
      law: "the nudge rule",
      history: { constructed: "a bridged write in a failed bash call" },
      corrupt: answering(CHECKPOINTS.nudge, () => false),
    },
    {
      // The rule before R8's wording: an item whose text says what it waits on still nudges.
      name: "the wording ignored",
      law: "the nudge rule",
      history: { constructed: "wait wording is the only reason" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
    {
      // A substring match reads "awaits" as "waits".
      name: "a wait phrase inside another word counted",
      law: "the nudge rule",
      history: { constructed: 'the near miss "awaits" names work' },
      corrupt: answering(CHECKPOINTS.nudge, () => false),
    },
    {
      // Reading "after" alone as a wait reads "after review" as one.
      name: "a head word counted without its tail",
      law: "the nudge rule",
      history: { constructed: 'the near miss "after review" names work' },
      corrupt: answering(CHECKPOINTS.nudge, () => false),
    },
    {
      // Keying the side log by bash id alone counts an earlier message's write.
      name: "an earlier message's write counted",
      law: "the nudge rule",
      history: { constructed: "an earlier message's write on a shared bash id" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "a recorded reason never nudges"
// ---------------------------------------------------------------------------------------------

/** Equal answers for the stream and a variant of it: the relation laws' check. */
function sameAnswer(observations: readonly Observation[], variant: string, law: string): Verdict {
  const nudge = observed(observations, CHECKPOINTS.nudge, law);
  if ("failed" in nudge) return nudge.failed;
  const other = observed(observations, variant, law);
  if ("failed" in other) return other.failed;
  return (
    differs(
      CHECKPOINTS.nudge,
      law,
      nudge.value,
      other.value,
      `the answer differs from the ${variant}`
    ) ?? pass
  );
}

oracleProperty({
  id: "todo-turn-end-nudge-recorded-reason",
  owns: [
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#needsTodoTurnEndNudge",
    "src/node/services/todos/todoStorage.ts#readTodosForSessionDir",
    "src/common/utils/todoList.ts#todoItemGivesWaitReason",
  ],
  law: {
    statement:
      "For every ending stream and saved list, dropping the open items whose waitingOn is a non-blank string leaves needsTodoTurnEndNudge's answer unchanged: such an item never triggers the nudge.",
    authority: `${DECISION}: waitingOn says what the open item waits on (the user, CI, a review, a merge queue, a background job).`,
    limits:
      "A relation between two calls: a production that never nudges keeps it, and the nudge rule judges that. Blank and non-string waitingOn are the nudge rule's.",
  },
  histories: nudgeHistories(),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations) =>
    sameAnswer(observations, CHECKPOINTS.withoutRecordedReasons, "a recorded reason never nudges"),
  calibrations: [
    {
      // The rule before waitingOn: an item whose text names only work nudges whatever it records.
      name: "waitingOn ignored",
      law: "a recorded reason never nudges",
      history: { constructed: "a recorded reason is the only one" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "an unsuccessful write is no write"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "todo-turn-end-nudge-unsuccessful-write",
  owns: [
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#needsTodoTurnEndNudge",
    "src/node/services/todos/todoStorage.ts#readTodosForSessionDir",
    "src/common/utils/todoList.ts#todoItemGivesWaitReason",
  ],
  law: {
    statement:
      "For every ending stream and saved list, dropping the stream's refused, failed and interrupted todo_write calls leaves needsTodoTurnEndNudge's answer unchanged: only a todo_write whose result reports success is a write.",
    authority: `${GATES}. An interrupted call has no result, so it reports no success.`,
    limits:
      "A relation between two calls: a production that never nudges keeps it, and the nudge rule judges that. Refusals and failures take the shapes the transcript and the side log store.",
  },
  histories: nudgeHistories(),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations) =>
    sameAnswer(
      observations,
      CHECKPOINTS.withoutUnsuccessfulWrites,
      "an unsuccessful write is no write"
    ),
  calibrations: [
    {
      name: "a refused write counted",
      law: "an unsuccessful write is no write",
      history: { constructed: "only unsuccessful writes" },
      corrupt: answering(CHECKPOINTS.nudge, () => true),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "the user-turn gate"
// ---------------------------------------------------------------------------------------------

/**
 * One stream start: a sent message (manual or automatic, synthetic or visible) or a resume of
 * the current turn (manual or automatic, a retry or not, of a user turn or not).
 */
type StreamStart =
  | { kind: "send"; automatic: boolean; synthetic: boolean }
  | { kind: "resume"; automatic: boolean; retry: boolean; previous: boolean };

const BOOLS = [false, true] as const;
const STARTS: readonly StreamStart[] = [
  ...BOOLS.flatMap((automatic) =>
    BOOLS.map((synthetic): StreamStart => ({ kind: "send", automatic, synthetic }))
  ),
  ...BOOLS.flatMap((automatic) =>
    BOOLS.flatMap((retry) =>
      BOOLS.map((previous): StreamStart => ({ kind: "resume", automatic, retry, previous }))
    )
  ),
];

/**
 * #7503's rule in its own terms: a send is the user's when the user typed it (manual) and it is
 * shown (not synthetic); a resume that Xum started on its own (automatic) and that retries
 * nothing is a machine wake, such as the resume after a sub-agent report; any other resume (a
 * retry, Retry, an answered question) continues the turn and keeps its origin.
 */
function userTurn(start: StreamStart): boolean {
  if (start.kind === "send") return !start.automatic && !start.synthetic;
  const machineWake = start.automatic && !start.retry;
  return machineWake ? false : start.previous;
}

oracleProperty({
  id: "todo-turn-end-nudge-user-turn-gate",
  owns: [
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#streamStartedByUserMessage",
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#resumedStreamStartedByUserMessage",
  ],
  law: {
    statement:
      "For every stream start, the nudge's user-turn gate admits it exactly when a message the user sent started its turn: a send that is manual and not synthetic, or a resume that is not an automatic non-retry (a machine wake) of a turn the gate admitted.",
    authority: `${USER_TURNS}. #7503 on resumes: an automatic resume that is not a retry "is a machine turn"; "Auto-retries and manual resumes (Retry, an answered question) keep the current turn's origin."`,
    limits:
      "Judged on the gate's two functions; which flags AgentSession passes for a compaction, a goal continuation or a wake is AgentSession's (agentSession.turnStopHooks tests).",
  },
  histories: STARTS,
  label: (start) =>
    start.kind === "send"
      ? `send automatic=${start.automatic} synthetic=${start.synthetic}`
      : `resume automatic=${start.automatic} retry=${start.retry} previous=${start.previous}`,
  model: (start) => userTurn(start),
  driver: (start, observe) => {
    try {
      observe(
        "user turn",
        start.kind === "send"
          ? streamStartedByUserMessage({ automatic: start.automatic, synthetic: start.synthetic })
          : resumedStreamStartedByUserMessage({
              previous: start.previous,
              automatic: start.automatic,
              retry: start.retry,
            })
      );
    } catch (error) {
      observe("user turn", { threw: String(error) });
    }
  },
  check: (_start, observations, expected) =>
    differs(
      "user turn",
      "the user-turn gate",
      observations.find((entry) => entry.checkpoint === "user turn")?.value,
      expected,
      "the gate misreads who started the turn"
    ) ?? pass,
  calibrations: [
    {
      name: "a machine wake admitted",
      law: "the user-turn gate",
      history: { enumerated: "send automatic=true synthetic=true" },
      corrupt: (trace) => trace.map((entry) => ({ ...entry, value: true })),
    },
    {
      name: "an automatic retry treated as a wake",
      law: "the user-turn gate",
      history: { enumerated: "resume automatic=true retry=true previous=true" },
      corrupt: (trace) => trace.map((entry) => ({ ...entry, value: false })),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "a stream without a bash call reads no side log"
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: "todo-turn-end-nudge-side-log-reads",
  owns: [
    "src/node/services/agentNotifications/todoTurnEndNudge.ts#needsTodoTurnEndNudge",
    "src/node/services/todos/todoStorage.ts#readTodosForSessionDir",
    "src/common/utils/todoList.ts#todoItemGivesWaitReason",
  ],
  law: {
    statement:
      "For every ending stream of a bash-only turn that ran no bash call, needsTodoTurnEndNudge does not read the side log.",
    authority:
      "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14 (Option B): a bash-only stream that ran no bash call does not read the side log. Such a stream has no `xum tool` call of its own (#8554, bd85a3b51b9: a bash-only turn reaches every other tool through `xum tool`, which runs in a bash call), and reading the side log parses the workspace's whole bridge-call journal.",
    limits:
      "Counts the reader's calls, not the bytes it reads. How often a stream that ran bash reads the side log is AgentSession's (it reads it at most once per turn end); whether it must is the nudge rule's, since a bridged write is found only there.",
  },
  histories: nudgeHistories(),
  resolve,
  reached,
  model,
  driver: drive,
  check: (_plan, observations, expected) => {
    const law = "a stream without a bash call reads no side log";
    const reads = observations.find((entry) => entry.checkpoint === CHECKPOINTS.sideLogReads)
      ?.value as number | undefined;
    if (reads === undefined) {
      return violation(CHECKPOINTS.sideLogReads, "the driver recorded no read count", law);
    }
    return expected.mayReadSideLog || reads === 0
      ? pass
      : violation(
          CHECKPOINTS.sideLogReads,
          "the side log was read for a stream that ran no bash call",
          law,
          { actual: reads, expected: 0 }
        );
  },
  calibrations: [
    {
      name: "the side log read for a reply without bash",
      law: "a stream without a bash call reads no side log",
      history: { constructed: "a bash-only reply without a bash call" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === CHECKPOINTS.sideLogReads ? { ...entry, value: 1 } : entry
        ),
    },
  ],
});
