/**
 * This oracle owns bash-only mode's promise that moving the tool calls into bash changes nothing a
 * consumer of tool calls shows or decides, checked on each consumer's state after every turn, after
 * a reconnect, after a reload and on the older page a compaction leaves. It owns the code that joins a bash call's side-log records to the consumers
 * (bridgeCalls.ts, bashResultCalls.ts, the aggregator's bridged-call paths, the question dock's
 * bridged rows, the report and task readers, the silent-continuation goal rule).
 *
 * ```ts
 * flat:      model calls todo_write(...), ask_user_question(...), task(...)   // a card each
 * bash-only: model calls bash("xum tool todo_write ...; xum tool ask_user_question ...")
 *   // → the same todo panel, open questions, bridged call records and their statuses,
 *   //   loaded skills, new-context request, next-request media, sub-agent report, created
 *   //   tasks, goal, notifications, and each bash card's kind, title and status: live and
 *   //   after a reload
 * bash-only, a call from a process its bash call left running // → the same, once it ended,
 *   //   also when it comes after the turn's stream ended
 * headless goal continuation that ends in text // → completes the goal in both modes
 * ```
 *
 * Why must a `todo_write` that a background process makes after its bash call returned change the
 * live todo panel? In flat mode the model's own call updates the panel at once. In bash-only the
 * call has no row of its own: only the side log (bridge-calls.jsonl) holds it, and the live
 * stream of bridged calls stops when the bash call's result goes to the model. A consumer that
 * reads bridged calls only while their bash call streams shows the stale plan until a reload.
 *
 * Three parts make the behavior. The side log: every `xum tool` call's record, keyed by the
 * assistant message and the bash call that made it. The join: each consumer reads a bash call's
 * bridged calls as the calls flat mode stores as rows, in side-log order, live and on replay. The
 * bash card: a bash-only bash part is a bash card with its description as title; its bridged call
 * records are joined to it in place of a card each.
 *
 * The law ("same state"): for every scripted or generated session, each consumer derives the same
 * state from the bash-only run as from the flat-mode run of the same tool calls (Decision by Thomas
 * Kosiewski (GitHub ThomasK33), 2026-12-11). The allowed differences are the bash part's own input
 * and stdout, token counts and timings. A bridged call's id is the bridge's own (`xumtool-<uuid>`),
 * so every observation names a call by the session call it is. A broken join shows as a todo plan
 * that never updates, a question the dock never offers or never closes, a sub-agent whose report
 * is lost, a skill the next turn forgets, or a goal that waits for a user nobody will be.
 *
 * The oracle knows by running both modes. One plan drives both: turns of steps, each step a bash
 * command and the calls the model makes in it, moved to the background or by a queued message,
 * with an answer to a question, a compaction and a headless goal continuation. The driver
 * (bashOnlyParityDriver.ts) runs each turn through the real request rebuild and StreamManager
 * with MockLanguageModelV3, so the real tools execute: in bash-only through the real bash tool,
 * the `xum` shim and the bridge's listener. It reads every consumer after each turn from the live
 * aggregator (which the driver reads after every event, as the UI renders), after a reconnect
 * (its live events delivered again, then a full replay into it), after a reload from a fresh HistoryService and a replayed aggregator, and
 * on the older page that reload loads after a compaction. Live side-log events travel by their
 * type and workspace, as AIService's do, and a sibling workspace's chat must accept none. The model
 * is the relation: each checkpoint's states of the two runs are equal.
 *
 * Limits: services whose state no consumer here reads (TaskService, the goal service, desktop
 * notifications) are in-memory fakes, the same in both runs. Inputs the bridge refuses before it
 * runs a tool (a schema error) are outside the domain: bash-only answers them on the bash call's
 * stderr, flat mode as the call's error. attach_file and new_context run only from a foreground
 * step, as the bridge refuses them once their bash call returned. So does an MCP call whose result
 * carries media: its media go with its bash call's result, which a call made after that result
 * went to the model cannot join, so they stay in the file the CLI saves. A request's media are
 * compared wherever it carries them (flat mode keeps an MCP image inside its own call's result,
 * bash-only sends it after the bash call's result) by type, name and size; the fixture's image and
 * attach_file's have the same three, so their order within one request is not observed.
 * Interactive goal continuations differ on purpose (design 13: a bash-only one waits for the user)
 * and are not generated.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";

import {
  FOREGROUND_ONLY,
  NOTES,
  QUESTION_TEXT,
  runMode,
  runWire,
  SESSION_TOOLS,
  SKILL_NAMES,
  type ConsumerState,
  type DriverFaults,
  type ModeRun,
  type PlannedCall,
  type PlannedStep,
  type PlannedTurn,
  type SessionPlan,
  type SessionTool,
  type StepMove,
  type TurnTrigger,
  type WireBody,
} from "./bashOnlyParityDriver";

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11: for every scripted or generated session, each consumer derives the same state from the bash-only run as from the flat-mode run of the same tool calls";
const DESIGN =
  "bash-only design 11 (the consumers that read bridged calls from the side log, live and on reload) and 6 (a background process may call any bridge tool, also after its bash call ended)";

// ---------------------------------------------------------------------------------------------
// Histories: turns of steps of calls, drawn as indexes the resolver turns into a legal plan.
// ---------------------------------------------------------------------------------------------

interface CallHistory {
  tool: number;
  variant: number;
}

interface StepHistory {
  /** 0 foreground, 1 background, 2 queued, 3 late (a turn's last step; else background). */
  move: number;
  calls: CallHistory[];
}

interface TurnHistory {
  /** 0 a user message, 1 the answer to the session's open question, 2 a goal continuation. */
  trigger: number;
  steps: StepHistory[];
}

interface SessionHistory {
  headless: boolean;
  /** Automatic rollover is off (auto-compaction at 100%): new_context refuses. */
  rolloverOff: boolean;
  turns: TurnHistory[];
  /** 0: none; else a compaction boundary before turn `compactBefore` (when it exists). */
  compactBefore: number;
}

const MAX_TURNS = 3;
const MAX_STEPS = 2;
const MAX_CALLS = 3;
const VARIANTS = 3;
const MOVES: readonly StepMove[] = ["foreground", "background", "queued", "late"];

const callArb = fc.record({
  tool: fc.nat({ max: SESSION_TOOLS.length - 1 }),
  variant: fc.nat({ max: VARIANTS - 1 }),
});
const stepArb = fc.record({
  move: fc.nat({ max: MOVES.length - 1 }),
  calls: fc.array(callArb, { maxLength: MAX_CALLS }),
});
const turnArb = fc.record({
  trigger: fc.nat({ max: 2 }),
  steps: fc.array(stepArb, { maxLength: MAX_STEPS }),
});
const historyArb: fc.Arbitrary<SessionHistory> = fc.record({
  headless: fc.boolean(),
  rolloverOff: fc.boolean(),
  turns: fc.array(turnArb, { minLength: 1, maxLength: MAX_TURNS }),
  compactBefore: fc.nat({ max: MAX_TURNS - 1 }),
});

/** A todo list in the order todo_write accepts (completed, in progress, pending). */
function todosOf(ordinal: number, variant: number): unknown[] {
  const lists = [
    [{ content: `Plan ${ordinal}`, status: "in_progress" }],
    [
      { content: `Plan ${ordinal}`, status: "completed" },
      { content: `Build ${ordinal}`, status: "pending" },
    ],
    [],
  ];
  return lists[variant % lists.length];
}

/**
 * Each tool's inputs, all valid for its schema: a variant picks a success or the tool's own
 * failure (a skill or file that does not exist), so failed statuses are compared too.
 */
function inputOf(tool: SessionTool, ordinal: number, variant: number): Record<string, unknown> {
  switch (tool) {
    case "todo_write":
      return { todos: todosOf(ordinal, variant) };
    case "ask_user_question":
      return {
        questions: [
          {
            question: QUESTION_TEXT,
            header: "Database",
            options: [
              { label: "Postgres", description: `Relational ${variant}` },
              { label: "SQLite", description: "Embedded" },
            ],
            multiSelect: false,
          },
        ],
      };
    case "agent_skill_read":
      return { name: variant < SKILL_NAMES.length ? SKILL_NAMES[variant] : "no-such-skill" };
    case "attach_file":
      return { path: ["shot.png", NOTES, "missing.png"][variant] };
    case "new_context":
      return {};
    case "notify":
      return { title: `Note ${ordinal}` };
    case "agent_report":
      return { reportMarkdown: `# Report ${ordinal}.${variant}`, title: `Report ${ordinal}` };
    case "set_goal":
      return { objective: `Goal ${ordinal}`, turnCap: 3 + variant };
    case "complete_goal":
      return { summary: `Finished at ${ordinal}` };
    case "task":
      return { agentId: "explore", prompt: `Work item ${ordinal}`, title: `Item ${ordinal}` };
    case "fixture_match":
      return { pattern: `p${variant}` };
    case "fixture_explode":
      return {};
    case "fixture_snapshot":
      // One image, two (a result's media past its first part), or an MCP error that carries one.
      return [{}, { views: 2 }, { fail: true }][variant];
  }
}

/**
 * The legal plan of a history. A headless session asks nothing (its policy disables
 * ask_user_question) and answers nothing; an interactive one has no goal continuation (it waits for
 * the user on purpose in bash-only). An answer needs an open question of an earlier turn. A step
 * that makes a call acting through its bash call's own result runs in the foreground. Only a turn's
 * last step is late: a later step's calls would come before its calls in flat mode, after them in
 * bash-only.
 */
function resolve(history: SessionHistory): SessionPlan {
  let ordinal = 0;
  let openQuestion: number | null = null;
  const turns = history.turns.map((turnHistory): PlannedTurn => {
    const trigger = triggerOf(turnHistory.trigger, history.headless, openQuestion);
    if (trigger.kind === "answer") openQuestion = null;
    const steps = turnHistory.steps.map((stepHistory, stepIndex): PlannedStep => {
      const calls = stepHistory.calls.map((callHistory): PlannedCall => {
        const picked = SESSION_TOOLS[callHistory.tool];
        const tool = history.headless && picked === "ask_user_question" ? "todo_write" : picked;
        const call = { ordinal, tool, input: inputOf(tool, ordinal, callHistory.variant) };
        if (tool === "ask_user_question") openQuestion = ordinal;
        ordinal += 1;
        return call;
      });
      const drawn = MOVES[stepHistory.move];
      const move = calls.some((call) => FOREGROUND_ONLY.has(call.tool))
        ? "foreground"
        : drawn === "late" && stepIndex < turnHistory.steps.length - 1
          ? "background"
          : drawn;
      return { echo: `step ${stepIndex} of ${ordinal}`, move, calls };
    });
    return { trigger, steps, finalText: `Done after ${ordinal} calls.` };
  });
  const compactBefore =
    history.compactBefore > 0 && history.compactBefore < turns.length
      ? history.compactBefore
      : null;
  return { headless: history.headless, rolloverOff: history.rolloverOff, turns, compactBefore };
}

function triggerOf(kind: number, headless: boolean, openQuestion: number | null): TurnTrigger {
  if (kind === 1 && !headless && openQuestion !== null) {
    return { kind: "answer", ordinal: openQuestion, answer: "SQLite" };
  }
  if (kind === 2 && headless) return { kind: "goal-continuation" };
  return { kind: "user", text: "Carry on." };
}

// ---------------------------------------------------------------------------------------------
// Reach: the states the law needs, read from the plan and the trace.
// ---------------------------------------------------------------------------------------------

const STATES = [
  "a bridged todo list",
  "a call from a background bash call after it returned",
  "a call moved to the background by a queued message",
  "a call from a background process after its turn's stream ended",
  "an answered bridged question",
  "a compaction boundary",
  "a headless goal continuation that ends in text",
  "a task created through the bridge",
  "an attachment the next request carries",
  "a skill read through the bridge",
  "an agent report through the bridge",
  "a notification through the bridge",
  "an MCP call through the bridge",
  "a failed MCP call through the bridge",
  "an MCP image the next request carries",
  "an MCP result with two images",
  "a failed MCP call that carries an image",
  "a new context requested through the bridge",
] as const;
type ParityState = (typeof STATES)[number];

const callsOf = (plan: SessionPlan, move?: StepMove): PlannedCall[] =>
  plan.turns.flatMap((turn) =>
    turn.steps.flatMap((step) => (move === undefined || step.move === move ? step.calls : []))
  );

const madeTool = (plan: SessionPlan, tool: SessionTool) =>
  callsOf(plan).some((call) => call.tool === tool);

/**
 * The flat run's states of every checkpoint as one: a consumer counts as reached when any
 * checkpoint shows it (a compaction hides earlier turns from the reload's). The reference run
 * decides what a history reached, so a bash-only fault fails the law, not the reach.
 */
function flatSeen(trace: readonly Observation[]): ConsumerState | undefined {
  const states = trace
    .filter(
      (observation) =>
        observation.checkpoint.startsWith("flat ") && observation.checkpoint !== "flat errors"
    )
    .map((observation) => observation.value as ConsumerState);
  if (states.length === 0) return undefined;
  const union = <K extends keyof ConsumerState>(key: K) =>
    states.flatMap((state) => state[key] as unknown[]);
  return {
    ...states[states.length - 1],
    todos: union("todos"),
    createdTasks: union("createdTasks") as string[],
    loadedSkills: union("loadedSkills") as string[],
    notifications: union("notifications") as string[],
    requestMedia: union("requestMedia") as string[][],
  };
}

function reached(plan: SessionPlan, trace: readonly Observation[]): ParityState[] {
  const seen = flatSeen(trace);
  const states: [ParityState, boolean][] = [
    ["a bridged todo list", (seen?.todos.length ?? 0) > 0],
    [
      "a call from a background bash call after it returned",
      callsOf(plan, "background").length > 0,
    ],
    ["a call moved to the background by a queued message", callsOf(plan, "queued").length > 0],
    [
      "a call from a background process after its turn's stream ended",
      callsOf(plan, "late").length > 0,
    ],
    ["an answered bridged question", plan.turns.some((turn) => turn.trigger.kind === "answer")],
    ["a compaction boundary", plan.compactBefore !== null],
    [
      "a headless goal continuation that ends in text",
      plan.turns.some(
        (turn) => turn.trigger.kind === "goal-continuation" && turn.steps.length === 0
      ),
    ],
    ["a task created through the bridge", (seen?.createdTasks.length ?? 0) > 0],
    [
      "an attachment the next request carries",
      seen?.requestMedia.some((media) => media.length > 0) === true,
    ],
    ["a skill read through the bridge", (seen?.loadedSkills.length ?? 0) > 0],
    ["an agent report through the bridge", madeTool(plan, "agent_report")],
    ["a notification through the bridge", (seen?.notifications.length ?? 0) > 0],
    ["an MCP call through the bridge", madeTool(plan, "fixture_match")],
    ["a failed MCP call through the bridge", madeTool(plan, "fixture_explode")],
    [
      "an MCP image the next request carries",
      madeTool(plan, "fixture_snapshot") &&
        seen?.requestMedia.some((media) => media.some((part) => part.startsWith("image/png::"))) ===
          true,
    ],
    ["an MCP result with two images", snapshotWith(plan, "views")],
    ["a failed MCP call that carries an image", snapshotWith(plan, "fail")],
    ["a new context requested through the bridge", madeTool(plan, "new_context")],
  ];
  return states.filter(([, entered]) => entered).map(([state]) => state);
}

/** The plan takes a snapshot with this input field (inputOf: `views` 2, `fail` true). */
const snapshotWith = (plan: SessionPlan, field: "views" | "fail") =>
  callsOf(plan).some((call) => call.tool === "fixture_snapshot" && call.input[field] !== undefined);

// Constructed histories: each enters several states, so each costs one session pair.
const call = (tool: SessionTool, variant = 0): CallHistory => ({
  tool: SESSION_TOOLS.indexOf(tool),
  variant,
});
const step = (move: number, ...calls: CallHistory[]): StepHistory => ({ move, calls });

const CONSTRUCTED: readonly {
  name: string;
  enters: readonly ParityState[];
  build: (base: SessionHistory) => SessionHistory;
}[] = [
  {
    // The pinned case: a plan written in the foreground, then finished by a background process.
    name: "a background todo_write after its bash call returned",
    enters: [
      "a bridged todo list",
      "a call from a background bash call after it returned",
      "an answered bridged question",
      "a skill read through the bridge",
      "an MCP image the next request carries",
      "an MCP result with two images",
      "a failed MCP call that carries an image",
    ],
    build: () => ({
      headless: false,
      rolloverOff: false,
      compactBefore: 0,
      turns: [
        {
          trigger: 0,
          steps: [
            step(0, call("todo_write"), call("agent_skill_read"), call("ask_user_question")),
            step(1, call("todo_write", 1)),
          ],
        },
        // The answer turn takes two snapshots, one with two images and one that fails with an
        // image: every image goes with the foreground bash call's result.
        {
          trigger: 1,
          steps: [step(0, call("fixture_snapshot", 1), call("fixture_snapshot", 2))],
        },
      ],
    }),
  },
  {
    name: "foreground results, then a queued move",
    enters: [
      "an attachment the next request carries",
      "a new context requested through the bridge",
      "a notification through the bridge",
      "a call moved to the background by a queued message",
      "a call from a background process after its turn's stream ended",
      "a bridged todo list",
    ],
    build: (base) => ({
      headless: base.headless,
      rolloverOff: false,
      compactBefore: 0,
      turns: [
        { trigger: 0, steps: [step(0, call("attach_file"), call("new_context"), call("notify"))] },
        { trigger: 0, steps: [step(2, call("todo_write"), call("notify", 1))] },
        { trigger: 0, steps: [step(3, call("todo_write", 1), call("agent_skill_read", 1))] },
      ],
    }),
  },
  {
    name: "a headless child's work: tasks, MCP, a report, a goal",
    enters: [
      "a task created through the bridge",
      "an MCP call through the bridge",
      "a failed MCP call through the bridge",
      "an agent report through the bridge",
      "a headless goal continuation that ends in text",
      "a compaction boundary",
    ],
    build: (base) => ({
      headless: true,
      rolloverOff: base.rolloverOff,
      compactBefore: 2,
      turns: [
        {
          trigger: 0,
          steps: [
            step(0, call("set_goal"), call("task"), call("fixture_match")),
            step(base.turns[0]?.steps[0]?.move ?? 1, call("agent_report"), call("task", 1)),
          ],
        },
        { trigger: 2, steps: [] },
        {
          trigger: 0,
          // A task after the compaction: the live chat still shows its line at a reconnect.
          steps: [step(0, call("task", 2), call("fixture_explode"), call("complete_goal"))],
        },
      ],
    }),
  },
];

// ---------------------------------------------------------------------------------------------
// The driver and the model.
// ---------------------------------------------------------------------------------------------

/** Both runs of the plan; each checkpoint's state is observed per mode. */
async function driveBoth(
  plan: SessionPlan,
  observe: (checkpoint: string, value: unknown) => void,
  faults: DriverFaults = {}
): Promise<void> {
  for (const mode of ["flat", "bashOnly"] as const) {
    const run: ModeRun = await runMode(plan, mode, mode === "bashOnly" ? faults : {});
    observe(`${mode} errors`, run.errors);
    for (const { checkpoint, state } of run.checkpoints) observe(`${mode} ${checkpoint}`, state);
  }
}

/**
 * The checkpoints the law compares: after each turn, after a reconnect delivered the live events
 * again and then a full replay into the live chat, after a reload, and after a compaction the older page the user scrolls back to.
 */
function model(plan: SessionPlan): { checkpoints: string[] } {
  return {
    checkpoints: [
      ...plan.turns.map((_, index) => `turn ${index}`),
      "redelivered",
      "reconnect",
      "reload",
      ...(plan.compactBefore === null ? [] : ["older page"]),
    ],
  };
}

const LAW = "same state";

function check(
  _plan: SessionPlan,
  observations: readonly Observation[],
  expected: { checkpoints: string[] }
): Verdict {
  const valueAt = (checkpoint: string) =>
    observations.find((observation) => observation.checkpoint === checkpoint)?.value;
  for (const mode of ["flat", "bashOnly"]) {
    const errors = valueAt(`${mode} errors`) as string[] | undefined;
    if (errors === undefined || errors.length > 0) {
      return violation(`${mode} errors`, `the ${mode} run failed: ${JSON.stringify(errors)}`, LAW);
    }
  }
  for (const checkpoint of expected.checkpoints) {
    const flat = valueAt(`flat ${checkpoint}`) as ConsumerState | undefined;
    const bashOnly = valueAt(`bashOnly ${checkpoint}`) as ConsumerState | undefined;
    if (flat === undefined || bashOnly === undefined) {
      return violation(checkpoint, "a run recorded no state at this checkpoint", LAW);
    }
    for (const consumer of Object.keys(flat) as (keyof ConsumerState)[]) {
      const difference = differs(
        `bashOnly ${checkpoint}`,
        LAW,
        bashOnly[consumer],
        flat[consumer],
        `${consumer} differs from the flat run's`
      );
      if (difference !== undefined) return difference;
    }
  }
  return pass;
}

/** A trace whose bash-only states at every checkpoint are `f` of the recorded ones. */
const mapBashOnlyStates =
  (f: (state: ConsumerState) => ConsumerState) =>
  (trace: readonly Observation[]): Observation[] =>
    trace.map((observation) =>
      observation.checkpoint.startsWith("bashOnly ") && observation.checkpoint !== "bashOnly errors"
        ? { ...observation, value: f(structuredClone(observation.value as ConsumerState)) }
        : observation
    );

oracleProperty({
  id: "bash-only-parity-same-state",
  owns: [
    "src/common/utils/tools/bridgeCalls.ts#bridgeCallAsNestedCall",
    "src/common/utils/tools/bridgeCalls.ts#liveBridgeCallResult",
    "src/common/utils/tools/bridgeCalls.ts#bridgedToolParts",
    "src/common/utils/tools/bridgeCalls.ts#bridgedCallsOfPart",
    "src/common/utils/tools/bridgeCalls.ts#bridgeCallsByBashCall",
    "src/common/utils/tools/bridgeCalls.ts#bashResultRequestsNewContext",
    "src/node/services/tools/bashResultCalls.ts#withResultCalls",
    "src/node/services/tools/bashResultCalls.ts#bridgedCallMedia",
    "src/node/services/xumToolBridge/bridgeCallLive.ts#bridgeCallLiveEvent",
    "src/node/services/tools/session_history.ts#withBridgedCalls",
    "src/browser/utils/messages/openAskUserQuestions.ts#bridgedQuestionRows",
    "src/browser/utils/messages/StreamingMessageAggregator.ts#StreamingMessageAggregator.loadBridgeCalls",
    "src/browser/utils/messages/StreamingMessageAggregator.ts#StreamingMessageAggregator.upsertBridgeCall",
    "src/browser/utils/messages/StreamingMessageAggregator.ts#StreamingMessageAggregator.bridgeCallsOf",
  ],

  law: {
    statement:
      "For every scripted or generated session, each consumer derives the same state from the bash-only run as from the flat-mode run of the same tool calls.",
    authority: `${DECISION}. ${DESIGN}.`,
    limits:
      "Compared after each turn (live aggregator), after a reconnect, after a reload, and on the older page after a compaction. The task, goal and notification services are in-memory fakes; inputs the bridge refuses before a tool runs and interactive goal continuations are not generated; attach_file, new_context and the MCP image tool run from foreground steps only.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 4,
    fixedSeeds: [1],
    bases: 1,
    states: [...STATES],
    constructed: CONSTRUCTED,
  },
  resolve,
  reached,
  model,
  driver: (plan, observe) => driveBoth(plan, observe),
  check,
  timeout: 600_000,
  calibrations: [
    {
      name: "a bridge that drops the todo_write side-log entry",
      law: LAW,
      history: { constructed: "a background todo_write after its bash call returned" },
      driver: (plan, observe) => driveBoth(plan, observe, { dropSideLogTool: "todo_write" }),
    },
    {
      name: "a task consumer keyed on toolName task that ignores bridged calls",
      law: LAW,
      history: { constructed: "a headless child's work: tasks, MCP, a report, a goal" },
      driver: (plan, observe) => driveBoth(plan, observe, { tasksWithoutSideLog: true }),
    },
    {
      name: "a bash-only bash part that falls back to the generic card",
      law: LAW,
      history: { constructed: "foreground results, then a queued move" },
      corrupt: mapBashOnlyStates((state) => ({
        ...state,
        bashCards: state.bashCards.map((card) => ({ ...card, kind: "generic" })),
      })),
    },
    {
      name: "a headless bash-only goal continuation that pauses on text",
      law: LAW,
      history: { constructed: "a headless child's work: tasks, MCP, a report, a goal" },
      driver: (plan, observe) => driveBoth(plan, observe, { bashOnlyGoalPolicyInteractive: true }),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// "rebuilt bytes": the prompt cache across a turn boundary.
// ---------------------------------------------------------------------------------------------

/** Drop cache markers: only their position moves between requests, by design. */
function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "cache_control")
        .map(([key, entry]) => [key, withoutCacheControl(entry)])
    );
  }
  return value;
}

async function driveWire(
  plan: SessionPlan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const run = await runWire(plan);
  observe("wire errors", run.errors);
  observe("wire", withoutCacheControl(run.turns));
}

/**
 * The turn boundaries the law compares: after each turn of the plan (the last one is followed by
 * the probe turn after a reload), except where a compaction boundary rewrites the conversation.
 */
function boundaries(plan: SessionPlan): number[] {
  return plan.turns.flatMap((_, index) => (plan.compactBefore === index + 1 ? [] : [index]));
}

const WIRE_LAW = "rebuilt bytes";

function checkWire(
  plan: SessionPlan,
  observations: readonly Observation[],
  expected: number[]
): Verdict {
  const valueAt = (checkpoint: string) =>
    observations.find((observation) => observation.checkpoint === checkpoint)?.value;
  const errors = valueAt("wire errors") as string[] | undefined;
  if (errors === undefined || errors.length > 0) {
    return violation("wire errors", `the run failed: ${JSON.stringify(errors)}`, WIRE_LAW);
  }
  const turns = valueAt("wire") as WireBody[][] | undefined;
  if (turns?.length !== plan.turns.length + 1) {
    return violation("wire", "the run did not send every turn's requests", WIRE_LAW);
  }
  for (const turn of expected) {
    const live = turns[turn].at(-1);
    const rebuilt = turns[turn + 1][0];
    if (live === undefined || rebuilt === undefined) {
      return violation("wire", `turn ${turn} or the next one sent no request`, WIRE_LAW);
    }
    const repeated = {
      system: rebuilt.system,
      tools: rebuilt.tools,
      messages: rebuilt.messages.slice(0, live.messages.length),
    };
    const difference = differs(
      "wire",
      WIRE_LAW,
      repeated,
      { system: live.system, tools: live.tools, messages: live.messages },
      `the request rebuilt after turn ${turn} does not repeat that turn's last request`
    );
    if (difference !== undefined) return difference;
    if (rebuilt.messages.length <= live.messages.length) {
      return violation("wire", `the request rebuilt after turn ${turn} adds nothing`, WIRE_LAW);
    }
  }
  return pass;
}

const WIRE_STATES = [
  "a rebuild after a turn with bridged calls",
  "a rebuild after a bridged call from a background bash call",
  "a rebuild after a bridged attachment",
  "a rebuild after a bridged MCP image",
  "a rebuild after a bridged new_context",
] as const;
type WireState = (typeof WIRE_STATES)[number];

function wireReached(plan: SessionPlan): WireState[] {
  const compared = boundaries(plan).map((turn) => plan.turns[turn]);
  const calls = compared.flatMap((turn) => turn.steps.flatMap((step) => step.calls));
  const states: [WireState, boolean][] = [
    ["a rebuild after a turn with bridged calls", calls.length > 0],
    [
      "a rebuild after a bridged call from a background bash call",
      compared.some((turn) =>
        turn.steps.some((step) => step.move !== "foreground" && step.calls.length > 0)
      ),
    ],
    ["a rebuild after a bridged attachment", calls.some((call) => call.tool === "attach_file")],
    ["a rebuild after a bridged MCP image", calls.some((call) => call.tool === "fixture_snapshot")],
    ["a rebuild after a bridged new_context", calls.some((call) => call.tool === "new_context")],
  ];
  return states.filter(([, entered]) => entered).map(([state]) => state);
}

const constructedNamed = (name: string) => {
  const found = CONSTRUCTED.find((history) => history.name === name);
  if (found === undefined) throw new Error(`no constructed history ${name}`);
  return found.build;
};

oracleProperty({
  id: "bash-only-parity-rebuilt-bytes",
  owns: [
    "src/node/services/tools/bashResultCalls.ts#withResultCalls",
    "src/node/services/tools/bashResultCalls.ts#bridgedCallMedia",
  ],
  law: {
    statement:
      "For every bash-only turn with bridge calls, the live provider request bytes equal the rebuilt ones.",
    authority:
      "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-11: for every bash-only turn with bridge calls, the live provider request bytes equal the rebuilt ones. Bash-only design 9: the chat message stores only what bash printed, so a turn's provider request is the same bytes live and on replay.",
    limits:
      "Compared on Anthropic's Messages wire body (cache_control markers removed) from the AI SDK provider over a scripted endpoint; a turn boundary that a compaction rewrites is not compared. Other providers' wire formats are the request-prefix parity oracle's.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 4,
    fixedSeeds: [1],
    bases: 1,
    states: [...WIRE_STATES],
    constructed: [
      {
        name: "background calls before the next turn",
        enters: [
          "a rebuild after a turn with bridged calls",
          "a rebuild after a bridged call from a background bash call",
          "a rebuild after a bridged MCP image",
        ],
        build: constructedNamed("a background todo_write after its bash call returned"),
      },
      {
        name: "foreground results before the next turn",
        enters: [
          "a rebuild after a turn with bridged calls",
          "a rebuild after a bridged attachment",
          "a rebuild after a bridged new_context",
        ],
        build: constructedNamed("foreground results, then a queued move"),
      },
    ],
  },
  resolve,
  reached: (plan) => wireReached(plan),
  model: (plan) => boundaries(plan),
  driver: driveWire,
  check: checkWire,
  timeout: 600_000,
  calibrations: [
    {
      // A rebuild that sends a bridged call's record with the bash result it belongs to.
      name: "a rebuilt bash result that carries its bridged calls",
      law: WIRE_LAW,
      history: { constructed: "foreground results before the next turn" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "wire") return observation;
          const turns = structuredClone(observation.value as WireBody[][]);
          const message = turns[1][0].messages.find((entry) =>
            JSON.stringify(entry).includes("tool_result")
          ) as { content: { type: string; content?: unknown }[] } | undefined;
          const result = message?.content.find((block) => block.type === "tool_result");
          if (result !== undefined) {
            result.content = [{ type: "text", text: "xum tool attach_file: ok" }];
          }
          return { ...observation, value: turns };
        }),
    },
  ],
});
