// Property tests (tear pbt under bun test) for the turn-end TODO nudge: needsTodoTurnEndNudge over
// an ending stream and its saved todos.json, the wait-reason predicate it uses, and the user-turn
// gate before it.
// Authority: decision by Thomas Kosiewski, 2026-12-14 (Option C): no nudge when every open item
// gives a wait reason, in its text or in waitingOn (blank or absent records none); the text clause
// is scripts/todo-nudge-audit.ts rule R8's wait phrases, as whole words in any case. #6720: only a
// successful todo_write of the ending stream counts ("A refused or failed call does not count").
// #8554: a bash-only turn writes through `xum tool` calls in its bash calls, read from the side log.
// #8671: a todo_write nested in an old code_execution part is no write. Decision by Thomas
// Kosiewski, 2026-12-14 (Option B): a bash-only stream that ran no bash call reads no side log.
// #7503: only a manual, non-synthetic send starts a user turn; an automatic resume that is not a
// retry is a machine wake; a retry or a manual resume keeps the turn's origin. AGENTS.md: invalid
// persisted state is filtered at load (a missing, unparsable or non-list file is no list).
import * as path from "node:path";
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import type { TodoItem } from "@/common/types/tools";
import type { BridgeCallRecord, CompletedMessagePart } from "@/common/types/stream";
import { bridgeCallsByBashCall } from "@/common/utils/tools/bridgeCalls";
import { todoItemGivesWaitReason } from "@/common/utils/todoList";
import { buildSessionFiles } from "@/node/services/sessionFiles/buildSessionFiles.testHarness";
import { SessionFilesMemory } from "@/node/services/sessionFiles/memorySessionFiles.testHarness";
import {
  needsTodoTurnEndNudge,
  resumedStreamStartedByUserMessage,
  streamStartedByUserMessage,
} from "./todoTurnEndNudge";

const SEED = 1;

// ---------------------------------------------------------------------------------------------
// Texts: a base agents wrote, with an R8 wait phrase or a near miss placed in it. The answer
// comes from how the text was built, never from a matcher.
// ---------------------------------------------------------------------------------------------

/** R8's wait phrases; "after #" is "after" and the # of an issue or PR number. */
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
  "after #123",
  "need your",
  "needs your",
  "need the user",
  "needs the user",
  "your go-ahead",
  "your choice",
  "your answer",
  "your approval",
  "watcher",
];
/** Near misses R8 reads as work: a phrase inside a longer word, or a head word with another tail. */
const NEAR_MISSES = [
  "awaits",
  "waiter",
  "nonce",
  "unblocked",
  "watchers",
  "waitForIdle",
  "wait_for_ci",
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
];
// The first WORK_BASES hold no R8 phrase (the last two of those wait, in other words R8 lacks);
// R8 reads the rest as waits, the last two although they name work.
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
];
const WORK_BASES = 6;
const LETTER_CASES: ReadonlyArray<(text: string) => string> = [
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
const WRAPS: ReadonlyArray<readonly [string, string]> = [
  ["", ""],
  ["(", ")"],
  ["", ":"],
  ["", ","],
  ['"', '"'],
  ["[", "]."],
  ["", "'s"],
];

interface Text {
  content: string;
  /** R8 reads a wait in it: a wait base, or a placed wait phrase. */
  waits: boolean;
}
const textGen = gen
  .tuple(
    gen.int(0, BASE_TEXTS.length - 1),
    gen.frequency<{ text: string; waits: boolean } | null>([
      [1, gen.constant(null)],
      [2, gen.constantFrom(...WAIT_PHRASES).map((text) => ({ text, waits: true }))],
      [2, gen.constantFrom(...NEAR_MISSES).map((text) => ({ text, waits: false }))],
    ]),
    gen.int(0, 2),
    gen.int(0, LETTER_CASES.length - 1),
    gen.int(0, WRAPS.length - 1)
  )
  .map(([base, insertion, position, letterCase, wrap]): Text => {
    const baseText = BASE_TEXTS[base];
    let placed = baseText;
    if (insertion !== null) {
      // A near miss ends with no word after it ("after #" with no number), so only a plain end.
      const [open, close] = insertion.waits ? WRAPS[wrap] : ["", ""];
      const wrapped = `${open}${insertion.text}${close}`;
      const at = insertion.waits ? position : 2;
      const firstWord = baseText.indexOf(" ");
      placed =
        at === 0
          ? `${wrapped} ${baseText}`
          : at === 2
            ? `${baseText} ${wrapped}`
            : `${baseText.slice(0, firstWord)} ${wrapped}${baseText.slice(firstWord)}`;
    }
    return {
      content: LETTER_CASES[letterCase](placed),
      waits: base >= WORK_BASES || insertion?.waits === true,
    };
  });

/** A waitingOn value, and whether it records a reason (a non-blank string). */
const WAITING_ON: ReadonlyArray<{
  value: { absent: true } | { written: unknown };
  recorded: boolean;
}> = [
  { value: { absent: true }, recorded: false },
  { value: { written: null }, recorded: false },
  { value: { written: "" }, recorded: false },
  { value: { written: "   " }, recorded: false },
  { value: { written: "CI" }, recorded: true },
  { value: { written: " the merge queue " }, recorded: true },
  { value: { written: 42 }, recorded: false },
  { value: { written: { reason: "CI" } }, recorded: false },
];

propTest(
  "an open item gives a wait reason exactly in a non-blank waitingOn or an R8 wait phrase",
  { seed: SEED, maxRuns: 400 },
  property(
    textGen,
    gen.constantFrom<"pending" | "in_progress">("pending", "in_progress"),
    gen.int(0, WAITING_ON.length - 1),
    (text, status, waitingOn, cx) => {
      const entry = WAITING_ON[waitingOn];
      cx.collect(text.waits ? "wait wording" : "work wording");
      // The list read keeps a string waitingOn and drops any other (todoStorage.ts coerceTodoItems).
      const todo: TodoItem =
        "written" in entry.value && typeof entry.value.written === "string"
          ? { content: text.content, status, waitingOn: entry.value.written }
          : { content: text.content, status };
      expect(todoItemGivesWaitReason(todo), `wait-reason:${text.content}`).toBe(
        entry.recorded || text.waits
      );
    }
  )
);

// ---------------------------------------------------------------------------------------------
// Streams: up to four calls, flat or bash-only, and side-log records of an earlier message.
// ---------------------------------------------------------------------------------------------

const MESSAGE_ID = "msg-ending";
const EARLIER_MESSAGE_ID = "msg-earlier";
const SUCCESS = { success: true, count: 2 };
const REFUSAL = { success: false, error: "todo_write is disabled for this agent" };
const FAILURE = "Invalid todo order at index 1: completed tasks must appear before pending tasks";
const TODO_INPUT = { todos: [{ content: "Add tests", status: "pending" }] };
type Outcome = "succeeded" | "refused" | "failed" | "interrupted";
type BashOutcome = "succeeded" | "failed" | "interrupted";
type Tool = "todo_write" | "other" | "plain" | "attach";
interface Call {
  tool: Tool;
  outcome: Outcome;
  /** A flat turn's call nested in a code_execution part, which only builds before #8671 saved. */
  nested: boolean;
  /** Shares the previous call's code_execution part or bash call. */
  joins: boolean;
  /** How the bash call that opens here ended (its bridged calls keep their own results). */
  bash: BashOutcome;
}
const callGen = gen
  .tuple(
    gen.constantFrom<Tool>("todo_write", "todo_write", "other", "plain", "attach"),
    gen.constantFrom<Outcome>("succeeded", "succeeded", "refused", "failed", "interrupted"),
    gen.bool(),
    gen.bool(),
    gen.constantFrom<BashOutcome>("succeeded", "failed", "interrupted")
  )
  .map(([tool, outcome, nested, joins, bash]): Call => ({ tool, outcome, nested, joins, bash }));

type ToolPart = Extract<CompletedMessagePart, { type: "dynamic-tool" }>;
type Shown =
  | { state: "output-available"; output: unknown; failed?: boolean }
  | { state: "input-available" };
const shownOf = (outcome: Outcome): Shown =>
  outcome === "succeeded"
    ? { state: "output-available", output: SUCCESS }
    : outcome === "refused"
      ? { state: "output-available", output: REFUSAL }
      : outcome === "failed"
        ? { state: "output-available", output: { success: false, error: FAILURE }, failed: true }
        : { state: "input-available" };
const BASH_SHOWN: Record<BashOutcome, Shown> = {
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
function bridgedResult(outcome: Outcome): BridgeCallRecord["result"] {
  if (outcome === "succeeded") return { output: SUCCESS, ui_only: null, ok: true, ts: 2 };
  if (outcome === "refused") return { output: REFUSAL, ui_only: null, ok: false, ts: 2 };
  if (outcome === "failed") return { output: { error: FAILURE }, ui_only: null, ok: false, ts: 2 };
  return null;
}
const record = (
  messageId: string,
  bashId: string,
  callId: string,
  toolName: string,
  outcome: Outcome
): BridgeCallRecord => ({
  callId,
  messageId,
  parentToolCallId: bashId,
  toolName,
  input: TODO_INPUT,
  ts: 1,
  processId: null,
  work: null,
  result: bridgedResult(outcome),
});

type Carrier = "direct" | "nested" | "bridged";
/**
 * Where a call runs: a bash-only turn has bash and attach_file, so its other calls run through
 * `xum tool` in a bash call (or are plain bash calls); a flat turn's calls are parts, or nested in
 * an old code_execution part.
 */
const carrierOf = (call: Call, bashOnly: boolean): Carrier =>
  call.tool === "attach" ? "direct" : bashOnly ? "bridged" : call.nested ? "nested" : "direct";

/** The stream's parts and the side log: bash calls are bash-0, bash-1, ... in order. */
function streamOf(calls: readonly Call[], bashOnly: boolean, earlier: readonly number[]) {
  const parts: CompletedMessagePart[] = [];
  const records = earlier.map((bash, index) =>
    record(
      EARLIER_MESSAGE_ID,
      `bash-${bash}`,
      `xumtool-earlier-${index}`,
      "todo_write",
      "succeeded"
    )
  );
  let container: { part: ToolPart; carrier: Carrier } | null = null;
  let bashCalls = 0;
  calls.forEach((call, index) => {
    const carrier = carrierOf(call, bashOnly);
    const name =
      call.tool === "todo_write"
        ? "todo_write"
        : call.tool === "attach"
          ? "attach_file"
          : carrier === "bridged"
            ? "agent_skill_read"
            : carrier === "direct" && call.tool === "plain"
              ? "bash"
              : "file_read";
    if (carrier === "direct") {
      container = null;
      parts.push(
        name === "bash"
          ? toolPart(
              `call-${index}`,
              name,
              { command: "make test", description: "test" },
              BASH_SHOWN[call.bash]
            )
          : toolPart(`call-${index}`, name, TODO_INPUT, shownOf(call.outcome))
      );
      return;
    }
    if (container === null || !call.joins || container.carrier !== carrier) {
      const part =
        carrier === "nested"
          ? toolPart(
              `code-${index}`,
              "code_execution",
              { code: "" },
              { state: "output-available", output: { success: true } }
            )
          : toolPart(
              `bash-${bashCalls++}`,
              "bash",
              {
                command: "xum tool todo_write --json @todos.json && make test",
                description: "todos, then test",
              },
              BASH_SHOWN[call.bash]
            );
      container = { part, carrier };
      parts.push(part);
    }
    if (carrier === "nested") {
      const nestedCall: NestedToolCall = {
        toolCallId: `nested-${index}`,
        toolName: name,
        input: TODO_INPUT,
        ...shownOf(call.outcome),
      };
      (container.part.nestedCalls ??= []).push(nestedCall);
    } else if (call.tool !== "plain") {
      records.push(
        record(MESSAGE_ID, container.part.toolCallId, `xumtool-${index}`, name, call.outcome)
      );
    }
  });
  parts.push({ type: "text", text: "Done." });
  return { parts, records, bashCalls };
}

// ---------------------------------------------------------------------------------------------
// Saved lists: items and malformed entries, in a file that holds a list or does not.
// ---------------------------------------------------------------------------------------------

type Entry =
  | { kind: "item"; status: "pending" | "in_progress" | "completed"; text: Text; waitingOn: number }
  | { kind: "malformed"; value: unknown };
const MALFORMED: readonly unknown[] = [
  null,
  "Add tests",
  { content: 5, status: "pending" },
  { content: "Add tests", status: "done" },
  { content: "Add tests" },
  { status: "pending", waitingOn: "CI" },
  ["Add tests", "pending"],
];
const entryGen = gen.frequency<Entry>([
  [
    6,
    gen
      .tuple(
        gen.constantFrom<"pending" | "in_progress" | "completed">(
          "pending",
          "in_progress",
          "completed"
        ),
        textGen,
        gen.int(0, WAITING_ON.length - 1)
      )
      .map(([status, text, waitingOn]): Entry => ({ kind: "item", status, text, waitingOn })),
  ],
  [1, gen.constantFrom(...MALFORMED).map((value): Entry => ({ kind: "malformed", value }))],
]);
type FileKind = "list" | "missing" | "truncated" | "wrapped";
function fileText(kind: FileKind, entries: readonly Entry[]): string | null {
  const values = entries.map((entry) => {
    if (entry.kind === "malformed") return entry.value;
    const waitingOn = WAITING_ON[entry.waitingOn].value;
    return {
      content: entry.text.content,
      status: entry.status,
      ...("written" in waitingOn ? { waitingOn: waitingOn.written } : {}),
    };
  });
  if (kind === "list") return JSON.stringify(values, null, 2);
  if (kind === "missing") return null;
  if (kind === "truncated") return JSON.stringify(values).slice(0, -1);
  return JSON.stringify({ todos: values });
}

const files = buildSessionFiles(SessionFilesMemory);
let sessions = 0;
async function nudgeOf(
  calls: readonly Call[],
  bashOnly: boolean,
  earlier: readonly number[],
  kind: FileKind,
  entries: readonly Entry[]
) {
  const sessionDir = path.join("/sessions", `s${sessions++}`);
  await files.promises.mkdir(sessionDir, { recursive: true });
  const text = fileText(kind, entries);
  // todos.json is the file name todo_write saves and every build reads (persisted state).
  if (text !== null) await files.promises.writeFile(path.join(sessionDir, "todos.json"), text);
  const built = streamOf(calls, bashOnly, earlier);
  const reads = { count: 0 };
  const nudge = await needsTodoTurnEndNudge({
    sessionDir,
    messageId: MESSAGE_ID,
    parts: built.parts,
    files,
    // AgentSession passes the side log only in a bash-only turn.
    ...(bashOnly
      ? {
          readBridgedCalls: () => {
            reads.count += 1;
            return Promise.resolve(bridgeCallsByBashCall(built.records));
          },
        }
      : {}),
  });
  return { nudge, reads: reads.count };
}

const write = (outcome: Outcome = "succeeded", bash: BashOutcome = "succeeded"): Call => ({
  tool: "todo_write",
  outcome,
  nested: false,
  joins: false,
  bash,
});
const item = (
  content: string,
  waitingOn = 0,
  status: "pending" | "completed" = "pending"
): Entry => ({
  kind: "item",
  status,
  text: { content, waits: false },
  waitingOn,
});

propTest(
  "the nudge is owed exactly for a successful write and an open item without a wait reason",
  { seed: SEED },
  property(
    gen.array(callGen, { maxLength: 4 }),
    gen.bool(),
    gen.array(gen.int(0, 2), { maxLength: 2 }),
    gen.constantFrom<FileKind>("list", "list", "list", "missing", "truncated", "wrapped"),
    gen.array(entryGen, { maxLength: 5 }),
    async (calls, bashOnly, earlier, kind, entries, cx) => {
      // A write: the stream's own todo_write whose result reports success, as a part or bridged
      // from one of its bash calls (however that bash call ended); a nested one is none.
      const wrote = calls.some(
        (call) =>
          call.tool === "todo_write" &&
          call.outcome === "succeeded" &&
          carrierOf(call, bashOnly) !== "nested"
      );
      const unexplained =
        kind === "list" &&
        entries.some(
          (entry) =>
            entry.kind === "item" &&
            entry.status !== "completed" &&
            !WAITING_ON[entry.waitingOn].recorded &&
            !entry.text.waits
        );
      cx.collect(wrote ? (unexplained ? "nudge" : "write, no nudge") : "no write");
      const { nudge, reads } = await nudgeOf(calls, bashOnly, earlier, kind, entries);
      expect(nudge, "nudge-rule").toBe(wrote && unexplained);
      // A bash-only stream that ran no bash call reads no side log.
      const ranBash = bashOnly && calls.some((call) => carrierOf(call, bashOnly) === "bridged");
      if (!ranBash) expect(reads, "no-side-log-read-without-bash").toBe(0);
    }
  )
    // The report's case: R8 phrases as the only reasons, and near misses that name work.
    .example([[write()], false, [], "list", [item("Merge after review")]])
    .example([[write()], false, [], "list", [item("Add tests waitForIdle"), item("Deploy", 4)]])
    .example([
      [write()],
      false,
      [],
      "list",
      [
        {
          kind: "item",
          status: "in_progress",
          text: { content: "RETRY UNTIL THE TEST PASSES", waits: true },
          waitingOn: 0,
        },
      ],
    ])
    // A recorded reason alone gives none; a blank one records none.
    .example([[write()], false, [], "list", [item("Add tests", 4)]])
    .example([[write()], false, [], "list", [item("Add tests", 4), item("Fix it", 3)]])
    .example([[write()], false, [], "list", [item("Add tests", 3, "completed")]])
    // Refused, failed and interrupted writes are no writes; a nested one is none either.
    .example([
      [write("refused"), write("failed"), write("interrupted")],
      false,
      [],
      "list",
      [item("Add tests")],
    ])
    .example([[{ ...write(), nested: true }], false, [], "list", [item("Add tests")]])
    // A bridged write in a failed or interrupted bash call still wrote the list.
    .example([[write("succeeded", "failed")], true, [], "list", [item("Add tests")]])
    .example([[write("succeeded", "interrupted")], true, [], "list", [item("Add tests")]])
    // An earlier message's bridged write on this stream's bash id is not this stream's.
    .example([
      [{ tool: "plain", outcome: "succeeded", nested: false, joins: false, bash: "succeeded" }],
      true,
      [0],
      "list",
      [item("Add tests")],
    ])
    // Two calls sharing one bash call: a refused write then a successful one.
    .example([
      [write("refused"), { ...write(), joins: true }],
      true,
      [],
      "list",
      [item("Add tests")],
    ])
    // A bash-only reply that ran no bash call reads no side log.
    .example([
      [{ tool: "attach", outcome: "succeeded", nested: false, joins: false, bash: "succeeded" }],
      true,
      [],
      "list",
      [item("Add tests")],
    ])
    // Malformed entries are skipped, around an item whose only reason is recorded; a file that
    // holds no list is no list.
    .example([
      [write()],
      false,
      [],
      "list",
      [
        ...MALFORMED.map((value): Entry => ({ kind: "malformed", value })).slice(0, 4),
        item("Add tests", 4),
      ],
    ])
    .example([
      [write()],
      false,
      [],
      "list",
      [
        { kind: "malformed", value: { content: "Add tests", status: "done" } },
        item("Fix the lint errors"),
      ],
    ])
    .example([[write()], false, [], "truncated", [item("Add tests")]])
    .example([[write()], false, [], "wrapped", [item("Add tests")]])
    .example([[write()], false, [], "missing", [item("Add tests")]])
);

propTest(
  "the user-turn gate admits only a turn a message the user sent started",
  { seed: SEED, maxRuns: 48 },
  property(gen.bool(), gen.bool(), gen.bool(), gen.bool(), (resume, automatic, flag, previous) => {
    if (!resume) {
      // A send is the user's when the user typed it (manual) and it is shown (not synthetic).
      expect(streamStartedByUserMessage({ automatic, synthetic: flag }), "send-gate").toBe(
        !automatic && !flag
      );
    } else {
      // An automatic resume that retries nothing is a machine wake; any other keeps the origin.
      expect(
        resumedStreamStartedByUserMessage({ previous, automatic, retry: flag }),
        "resume-gate"
      ).toBe(automatic && !flag ? false : previous);
    }
  })
);
