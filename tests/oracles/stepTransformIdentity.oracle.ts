/**
 * This oracle owns the identity promise of two transforms that run on the messages of every
 * provider request: `sanitizeToolInputs` (`src/browser/utils/messages/sanitizeToolInput.ts`),
 * which gives a stored tool call whose input is no object the input `{}`, and
 * `dropWhitespaceOnlyAssistantText` (`src/node/services/messagePipeline.ts`), which drops the
 * whitespace-only text a model streams before a tool call from the steps a turn already ran. Where
 * either has nothing to change, it returns the very objects it was given, so a caller tells
 * "nothing changed" by identity: prepareStep then adds no `messages` to its result.
 *
 * ```ts
 * sanitizeToolInputs([user, assistant(call({ command: "ls" }))]) // → [user, assistant], the same objects
 * sanitizeToolInputs([assistant(text, call(["run"]))])          // → [{ ...assistant, parts: [text, call({})] }]
 * sanitizeToolInputs([user(call("ls"))])                        // → [user]: only assistant rows carry calls
 * dropWhitespaceOnlyAssistantText(messages)                     // → messages, when no assistant part is "\n\n"
 * dropWhitespaceOnlyAssistantText([user, assistant("\n\n", c)]) // → [user, { ...assistant, content: [c] }], a new array
 * ```
 *
 * For every message list, `sanitizeToolInputs` returns, at each index, the same row object when
 * that row is not an assistant row with a dynamic-tool part whose input is not a plain object, and
 * otherwise a new row whose parts are the old parts with each such input replaced by `{}`; it never
 * modifies its input ("tool inputs keep identity"). For every message list,
 * `dropWhitespaceOnlyAssistantText` returns the same array object when no assistant message has a
 * whitespace-only text part; otherwise it returns a new array in which each such message drops
 * those parts, and every other message is the same object ("whitespace drops keep identity"). The
 * edges: a user row's tool part keeps its input, whatever it is; an assistant message whose content
 * is a string keeps it, even a whitespace one, since only parts are dropped; a reasoning part is no
 * text part, so whitespace reasoning stays; the empty text counts as whitespace-only.
 *
 * The model reads the history's names alone: which tool inputs are plain objects (an object with a
 * field, the empty object) and which are not (an array, null, a string, a number, a boolean), and
 * which texts are whitespace-only. From them it decides, per row, whether the row is owed a change,
 * and writes the owed row from the given one by replacing those inputs or dropping those parts. The
 * driver hands production a deep copy of the plan, so the plan stays the model's untouched witness,
 * and records plain data: per index, whether production returned the object it was given and the
 * returned row when it did not; whether the returned array is the given one; and the given list
 * after the call.
 *
 * The grammar. Reconstruction: a tool-input history is up to six user or assistant rows of up to
 * six parts each, text, reasoning or dynamic-tool, with any of the seven inputs above; a
 * step history is up to six system, user (string or text parts), assistant (string or parts of
 * text, reasoning and tool calls) and tool messages, with texts from "", " ", "\n\n", "\t", "a" and
 * " a\n". Ablation: user rows with tool parts and user whitespace text are where a role check
 * shows; assistant rows with object inputs only, and lists with nothing to drop, are where identity
 * shows; whitespace reasoning and string content are where a part-type check shows. Range: the
 * lengths above, with the empty list and the empty row included. Exclusion: a tool part with no
 * input at all is not generated (undefined is no plain data the driver can record); a whitespace
 * character other than space, newline and tab is not generated.
 *
 * Limits. Part identity inside a changed row is not judged, only its value. Where the transforms
 * run (convertMessagesForProvider, transformStepMessages) and what the provider receives belong to
 * requestPrefixParity.
 */

import fc from "fast-check";
import type { ModelMessage } from "ai";
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles";
import type { MuxMessage, MuxToolPart } from "@/common/types/message";
import { sanitizeToolInputs } from "@/browser/utils/messages/sanitizeToolInput";
import { dropWhitespaceOnlyAssistantText } from "@/node/services/messagePipeline";

const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q10)";

/** What a row or message became: the given object, or a new one with this value. */
type Outcome<T> = { same: true } | { same: false; value: T };

/** The observed or owed outcome per index, and the given list after the call. */
const outcomes = <T>(given: readonly T[], returned: readonly T[]): Outcome<T>[] =>
  returned.map((value, index) =>
    value === given[index] ? { same: true } : { same: false, value: structuredClone(value) }
  );

const observed = (trace: readonly Observation[], checkpoint: string): unknown =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value;

const replaced = (trace: readonly Observation[], checkpoint: string, value: unknown) =>
  trace.map((entry) => (entry.checkpoint === checkpoint ? { checkpoint, value } : entry));

// ---------------------------------------------------------------------------------------------
// Tool inputs keep identity

/** Stored tool inputs: plain objects, which providers accept, and what an older build left. */
const TOOL_INPUTS = {
  object: { command: "ls" },
  empty: {},
  array: ["run"],
  null: null,
  string: "ls",
  number: 7,
  boolean: true,
} as const;
type InputKind = keyof typeof TOOL_INPUTS;
const PLAIN_INPUTS: ReadonlySet<InputKind> = new Set<InputKind>(["object", "empty"]);
const NON_OBJECT_INPUTS = (Object.keys(TOOL_INPUTS) as InputKind[]).filter(
  (kind) => !PLAIN_INPUTS.has(kind)
);

type RowPart = { kind: "text" } | { kind: "reasoning" } | { kind: "tool"; input: InputKind };
interface Row {
  role: "user" | "assistant";
  parts: RowPart[];
}
interface SanitizePlan {
  rows: readonly Row[];
  messages: MuxMessage[];
}

const rowPartArb: fc.Arbitrary<RowPart> = fc.oneof(
  fc.record({ kind: fc.constant("text" as const) }),
  fc.record({ kind: fc.constant("reasoning" as const) }),
  fc.record({
    kind: fc.constant("tool" as const),
    input: fc.constantFrom(...(Object.keys(TOOL_INPUTS) as InputKind[])),
  })
);
const rowArb: fc.Arbitrary<Row> = fc.record({
  role: fc.constantFrom("user" as const, "assistant" as const),
  parts: fc.array(rowPartArb, { maxLength: 6 }),
});

function muxPart(part: RowPart, id: string): MuxMessage["parts"][number] {
  if (part.kind === "text") return { type: "text", text: "listing" };
  if (part.kind === "reasoning") return { type: "reasoning", text: "thinking" };
  return {
    type: "dynamic-tool",
    toolCallId: id,
    toolName: "bash",
    state: "output-available",
    input: structuredClone(TOOL_INPUTS[part.input]),
    output: { exitCode: 0 },
  } as MuxToolPart;
}

const resolveRows = (rows: readonly Row[]): SanitizePlan => ({
  rows,
  messages: rows.map((row, i) => ({
    id: `row-${i}`,
    role: row.role,
    parts: row.parts.map((part, j) => muxPart(part, `call-${i}-${j}`)),
  })),
});

const isRepairedInput = (row: Row, part: RowPart) =>
  row.role === "assistant" && part.kind === "tool" && !PLAIN_INPUTS.has(part.input);

interface SanitizeExpected {
  rows: Outcome<MuxMessage>[];
  input: MuxMessage[];
}

function sanitizeModel(plan: SanitizePlan): SanitizeExpected {
  const rows = plan.messages.map((message, i): Outcome<MuxMessage> => {
    const row = plan.rows[i];
    if (!row.parts.some((part) => isRepairedInput(row, part))) return { same: true };
    const parts = message.parts.map((part, j) =>
      isRepairedInput(row, row.parts[j]) ? { ...part, input: {} } : part
    );
    return { same: false, value: { ...message, parts } };
  });
  return { rows, input: plan.messages };
}

const SANITIZED = "a non-object tool input is sanitized";
const KEPT_OBJECTS = "an assistant row whose tool inputs are all objects";
const USER_TOOL = "a user row with a tool input that is no object";
const inputState = (kind: InputKind) => `an assistant tool input that is ${kind}`;

function* sanitizeReached(plan: SanitizePlan): Iterable<string> {
  for (const row of plan.rows) {
    const tools = row.parts.flatMap((part) => (part.kind === "tool" ? [part.input] : []));
    const bad = tools.filter((input) => !PLAIN_INPUTS.has(input));
    if (row.role === "user") {
      if (bad.length > 0) yield USER_TOOL;
      continue;
    }
    if (bad.length > 0) yield SANITIZED;
    else if (tools.length > 0) yield KEPT_OBJECTS;
    for (const kind of bad) yield inputState(kind);
  }
}

const tool = (input: InputKind): RowPart => ({ kind: "tool", input });
const SANITIZE_STATES = [SANITIZED, KEPT_OBJECTS, USER_TOOL, ...NON_OBJECT_INPUTS.map(inputState)];
const TOOL_INPUTS_LAW = "tool inputs keep identity";

oracleProperty({
  id: "step-transform-identity-tool-inputs",
  owns: [
    "src/browser/utils/messages/sanitizeToolInput.ts#sanitizeToolInputs",
    "src/browser/utils/messages/sanitizeToolInput.ts#hasNonObjectToolInput",
  ],
  law: {
    statement:
      "For every message list, sanitizeToolInputs returns, at each index, the same row object when that row is not an assistant row with a dynamic-tool part whose input is not a plain object, and otherwise a new row whose parts are the old parts with each such input replaced by {}. It never modifies its input.",
    authority: `${DECISION}: adopt identity law Q-B. sanitizeToolInputs' JSDoc: "New array with sanitized messages (original messages are not modified)".`,
    limits:
      "Part identity inside a changed row is not judged, only its value. A tool part with no input is not generated. What reaches the provider belongs to requestPrefixParity.",
  },
  histories: {
    arbitrary: fc.array(rowArb, { maxLength: 6 }),
    runs: 100,
    fixedSeeds: [1],
    states: SANITIZE_STATES,
    constructed: [
      {
        name: "an assistant row with every input that is no object",
        enters: [SANITIZED, ...NON_OBJECT_INPUTS.map(inputState)],
        build: (generated) => [
          ...generated.slice(0, 4),
          { role: "assistant", parts: [{ kind: "text" }, ...NON_OBJECT_INPUTS.map(tool)] },
        ],
      },
      {
        name: KEPT_OBJECTS,
        enters: [KEPT_OBJECTS],
        build: (generated) => [
          { role: "assistant", parts: [{ kind: "reasoning" }, tool("object"), tool("empty")] },
          ...generated.slice(0, 4),
        ],
      },
      {
        name: USER_TOOL,
        enters: [USER_TOOL],
        build: (generated) => [
          ...generated.slice(0, 4),
          { role: "user", parts: [tool("string"), tool("array")] },
        ],
      },
    ],
  },
  resolve: resolveRows,
  model: sanitizeModel,
  reached: sanitizeReached,
  driver: (plan, observe) => {
    const given = structuredClone(plan.messages);
    const returned = sanitizeToolInputs(given);
    observe("rows", outcomes(given, returned));
    observe("input", structuredClone(given));
  },
  check: (_plan, trace, expected): Verdict =>
    differs("rows", TOOL_INPUTS_LAW, observed(trace, "rows"), expected.rows) ??
    differs("input", TOOL_INPUTS_LAW, observed(trace, "input"), expected.input) ??
    pass,
  calibrations: [
    {
      name: "an unchanged row comes back as a copy ({ ...msg })",
      law: TOOL_INPUTS_LAW,
      history: { constructed: KEPT_OBJECTS },
      corrupt: (trace, plan) => {
        const rows = observed(trace, "rows") as Outcome<MuxMessage>[];
        const index = rows.findIndex((row) => row.same);
        if (index < 0) return undefined;
        const copy = { same: false, value: plan.messages[index] };
        return replaced(trace, "rows", rows.with(index, copy));
      },
    },
    {
      name: "the input is sanitized in place",
      law: TOOL_INPUTS_LAW,
      history: { constructed: "an assistant row with every input that is no object" },
      corrupt: (trace, plan) => replaced(trace, "input", sanitizeToolInputs(plan.messages)),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// Whitespace drops keep identity

const TEXTS = ["", " ", "\n\n", "\t", "a", " a\n"] as const;
type Text = (typeof TEXTS)[number];
const WHITESPACE_ONLY: ReadonlySet<Text> = new Set<Text>(["", " ", "\n\n", "\t"]);

type StepPart = { kind: "text"; text: Text } | { kind: "reasoning"; text: Text } | { kind: "call" };
type StepMessage =
  | { role: "system" }
  | { role: "user"; content: Text | Text[] }
  | { role: "assistant"; content: Text | StepPart[] }
  | { role: "tool" };
interface StepPlan {
  steps: readonly StepMessage[];
  messages: ModelMessage[];
}

const textArb = fc.constantFrom(...TEXTS);
const stepPartArb: fc.Arbitrary<StepPart> = fc.oneof(
  fc.record({ kind: fc.constant("text" as const), text: textArb }),
  fc.record({ kind: fc.constant("reasoning" as const), text: textArb }),
  fc.record({ kind: fc.constant("call" as const) })
);
const stepMessageArb: fc.Arbitrary<StepMessage> = fc.oneof(
  fc.record({ role: fc.constant("system" as const) }),
  fc.record({
    role: fc.constant("user" as const),
    content: fc.oneof(textArb, fc.array(textArb, { maxLength: 3 })),
  }),
  fc.record({
    role: fc.constant("assistant" as const),
    content: fc.oneof(textArb, fc.array(stepPartArb, { maxLength: 4 })),
  }),
  fc.record({ role: fc.constant("tool" as const) })
);

function stepPart(part: StepPart, id: string) {
  if (part.kind === "call") {
    return {
      type: "tool-call" as const,
      toolCallId: id,
      toolName: "bash",
      input: { command: "ls" },
    };
  }
  return { type: part.kind, text: part.text };
}

function modelMessage(step: StepMessage, i: number): ModelMessage {
  switch (step.role) {
    case "system":
      return { role: "system", content: "You are a coding agent." };
    case "user":
      return {
        role: "user",
        content:
          typeof step.content === "string"
            ? step.content
            : step.content.map((text) => ({ type: "text" as const, text })),
      };
    case "assistant":
      return {
        role: "assistant",
        content:
          typeof step.content === "string"
            ? step.content
            : step.content.map((part, j) => stepPart(part, `call-${i}-${j}`)),
      };
    case "tool":
      return {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call-${i}`,
            toolName: "bash",
            output: { type: "json", value: { exitCode: 0 } },
          },
        ],
      };
  }
}

const resolveSteps = (steps: readonly StepMessage[]): StepPlan => ({
  steps,
  messages: steps.map(modelMessage),
});

const isDroppedPart = (part: StepPart) => part.kind === "text" && WHITESPACE_ONLY.has(part.text);
/** An assistant message's parts, or none when it is another role or its content is a string. */
const assistantParts = (step: StepMessage): readonly StepPart[] =>
  step.role === "assistant" && typeof step.content !== "string" ? step.content : [];
/** The assistant parts this message must drop. */
const droppedParts = (step: StepMessage) => assistantParts(step).filter(isDroppedPart);

interface StepExpected {
  sameArray: boolean;
  messages: Outcome<ModelMessage>[];
}

function stepModel(plan: StepPlan): StepExpected {
  const messages = plan.messages.map((message, i): Outcome<ModelMessage> => {
    const step = plan.steps[i];
    if (droppedParts(step).length === 0) return { same: true };
    const parts = assistantParts(step);
    const content = (message.content as unknown[]).filter((_, j) => !isDroppedPart(parts[j]));
    return { same: false, value: { ...message, content } as ModelMessage };
  });
  return { sameArray: messages.every((outcome) => outcome.same), messages };
}

const DROPPED = "an assistant message drops a whitespace-only text part";
const NOTHING = "a list with no whitespace-only assistant text part";
const USER_WHITESPACE = "a user message with whitespace-only text";
const STRING_WHITESPACE = "an assistant message whose string content is whitespace";
const REASONING_WHITESPACE = "an assistant message with whitespace-only reasoning";

function* stepReached(plan: StepPlan): Iterable<string> {
  yield plan.steps.some((step) => droppedParts(step).length > 0) ? DROPPED : NOTHING;
  for (const step of plan.steps) {
    const content = step.role === "user" || step.role === "assistant" ? step.content : [];
    if (typeof content === "string") {
      if (WHITESPACE_ONLY.has(content))
        yield step.role === "user" ? USER_WHITESPACE : STRING_WHITESPACE;
      continue;
    }
    for (const part of content) {
      if (typeof part === "string" && WHITESPACE_ONLY.has(part)) yield USER_WHITESPACE;
      if (typeof part !== "string" && part.kind === "reasoning" && WHITESPACE_ONLY.has(part.text)) {
        yield REASONING_WHITESPACE;
      }
    }
  }
}

const WHITESPACE_LAW = "whitespace drops keep identity";

oracleProperty({
  id: "step-transform-identity-whitespace-drops",
  owns: [
    "src/node/services/messagePipeline.ts#dropWhitespaceOnlyAssistantText",
    "src/node/services/messagePipeline.ts#isSendableAssistantPart",
  ],
  law: {
    statement:
      "For every message list, dropWhitespaceOnlyAssistantText returns the same array object when no assistant message has a whitespace-only text part. Otherwise it returns a new array in which each such message drops those parts, and every other message is the same object.",
    authority: `${DECISION}: adopt identity law Q-D. dropWhitespaceOnlyAssistantText's JSDoc: "Returns the same array when nothing changed, as the other step transforms do: prepareStep then adds no \`messages\` to its result".`,
    limits:
      "Whitespace is space, newline and tab; other characters String.prototype.trim removes are not generated. Part identity inside a changed message is not judged. Where the transform runs belongs to requestPrefixParity.",
  },
  histories: {
    arbitrary: fc.array(stepMessageArb, { maxLength: 6 }),
    runs: 100,
    fixedSeeds: [1],
    states: [DROPPED, NOTHING, USER_WHITESPACE, STRING_WHITESPACE, REASONING_WHITESPACE],
    constructed: [
      {
        name: "a step's whitespace before a tool call, beside a kept message",
        enters: [DROPPED],
        build: (generated) => [
          { role: "user", content: ["a"] },
          ...generated.slice(0, 4),
          { role: "assistant", content: [{ kind: "text", text: "\n\n" }, { kind: "call" }] },
        ],
      },
      {
        name: NOTHING,
        enters: [NOTHING, USER_WHITESPACE, STRING_WHITESPACE, REASONING_WHITESPACE],
        build: () => [
          { role: "system" },
          { role: "user", content: [" ", "a"] },
          { role: "assistant", content: "\n\n" },
          {
            role: "assistant",
            content: [
              { kind: "reasoning", text: "\t" },
              { kind: "text", text: " a\n" },
            ],
          },
          { role: "tool" },
        ],
      },
      {
        name: "every message drops a part",
        enters: [DROPPED],
        build: () => [
          { role: "assistant", content: [{ kind: "text", text: "" }, { kind: "call" }] },
          { role: "assistant", content: [{ kind: "text", text: " " }] },
        ],
      },
    ],
  },
  resolve: resolveSteps,
  model: stepModel,
  reached: stepReached,
  driver: (plan, observe) => {
    const given = structuredClone(plan.messages);
    const returned = dropWhitespaceOnlyAssistantText(given);
    observe("array", { same: returned === given });
    observe("messages", outcomes(given, returned));
  },
  check: (_plan, trace, expected): Verdict =>
    differs("array", WHITESPACE_LAW, observed(trace, "array"), { same: expected.sameArray }) ??
    differs("messages", WHITESPACE_LAW, observed(trace, "messages"), expected.messages) ??
    pass,
  calibrations: [
    {
      name: "a new array when nothing changed (returns result)",
      law: WHITESPACE_LAW,
      history: { constructed: NOTHING },
      corrupt: (trace) => replaced(trace, "array", { same: false }),
    },
  ],
});
