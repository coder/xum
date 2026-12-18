// Property tests (tear pbt under bun test) of the identity promise of
// dropWhitespaceOnlyAssistantText, ported from the stepTransformIdentity oracle
// (@tanstack/oracles), law "whitespace drops keep identity".
//
// For every message list, dropWhitespaceOnlyAssistantText returns the same array object when no
// assistant message has a whitespace-only text part. Otherwise it returns a new array in which each
// such message drops those parts, and every other message is the same object. The edges: an
// assistant message whose content is a string keeps it, even a whitespace one, since only parts are
// dropped; a reasoning part is no text part, so whitespace reasoning stays; the empty text counts as
// whitespace-only; a user message's whitespace text stays.
// Authority: decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q10): adopt identity law
// Q-D; dropWhitespaceOnlyAssistantText's JSDoc ("Returns the same array when nothing changed, as the
// other step transforms do: prepareStep then adds no `messages` to its result").
// Limits: whitespace is space, newline and tab; other characters String.prototype.trim removes are
// not generated. Part identity inside a changed message is not judged. Where the transform runs
// (convertMessagesForProvider, transformStepMessages) belongs to requestPrefixParity.tear.test.ts.
//
// The model reads the history's names alone (which texts are whitespace-only) and writes the owed
// message from the given one by dropping those parts. The driver hands production a deep copy of
// the plan and records whether the returned array is the given one and, per index, whether each
// message is the given object and the returned message when it is not. Grammar: up to six system,
// user (string or text parts), assistant (string or parts of text, reasoning and tool calls) and
// tool messages, with texts from "", " ", "\n\n", "\t", "a" and " a\n".
import { expect, test } from "bun:test";
import { gen, property, sample, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { ModelMessage } from "ai";
import { dropWhitespaceOnlyAssistantText } from "./messagePipeline";

const SEED = 1;

/** What a message became: the given object, or a new one with this value. */
type Outcome<T> = { same: true } | { same: false; value: T };

/** The observed outcome per index: identity first, the value only of a new message. */
const outcomes = <T>(given: readonly T[], returned: readonly T[]): Array<Outcome<T>> =>
  returned.map((value, index) =>
    value === given[index] ? { same: true } : { same: false, value: structuredClone(value) }
  );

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

const textGen: Gen<Text> = gen.constantFrom(...TEXTS);
const stepPartGen: Gen<StepPart> = gen.oneOf(
  textGen.map((text): StepPart => ({ kind: "text", text })),
  textGen.map((text): StepPart => ({ kind: "reasoning", text })),
  gen.constant<StepPart>({ kind: "call" })
);
const userContentGen: Gen<Text | Text[]> = gen.oneOf(
  textGen.map((text): Text | Text[] => text),
  gen.array(textGen, { maxLength: 3 })
);
const assistantContentGen: Gen<Text | StepPart[]> = gen.oneOf(
  textGen.map((text): Text | StepPart[] => text),
  gen.array(stepPartGen, { maxLength: 4 })
);
const stepMessageGen: Gen<StepMessage> = gen.oneOf(
  gen.constant<StepMessage>({ role: "system" }),
  userContentGen.map((content): StepMessage => ({ role: "user", content })),
  assistantContentGen.map((content): StepMessage => ({ role: "assistant", content })),
  gen.constant<StepMessage>({ role: "tool" })
);
const stepsGen: Gen<StepMessage[]> = gen.array(stepMessageGen, { maxLength: 6 });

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

/** Whether the array comes back as given, and the owed outcome per message. */
function stepModel(plan: StepPlan): { sameArray: boolean; messages: Array<Outcome<ModelMessage>> } {
  const messages = plan.messages.map((message, i): Outcome<ModelMessage> => {
    const step = plan.steps[i];
    if (droppedParts(step).length === 0) return { same: true };
    const parts = assistantParts(step);
    const content: unknown[] = (message.content as unknown[]).filter(
      (_, j) => !isDroppedPart(parts[j])
    );
    const changed: unknown = { ...message, content };
    return { same: false, value: changed as ModelMessage };
  });
  return { sameArray: messages.every((outcome) => outcome.same), messages };
}

const DROPPED = "an assistant message drops a whitespace-only text part";
const NOTHING = "a list with no whitespace-only assistant text part";
const USER_WHITESPACE = "a user message with whitespace-only text";
const STRING_WHITESPACE = "an assistant message whose string content is whitespace";
const REASONING_WHITESPACE = "an assistant message with whitespace-only reasoning";
const STEP_STATES = [DROPPED, NOTHING, USER_WHITESPACE, STRING_WHITESPACE, REASONING_WHITESPACE];

function* stepReached(steps: readonly StepMessage[]): Iterable<string> {
  yield steps.some((step) => droppedParts(step).length > 0) ? DROPPED : NOTHING;
  for (const step of steps) {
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

/** The base the first construction is built on, as the oracle built it on a generated history. */
const [{ value: BASE }] = sample(stepsGen, { seed: SEED, count: 1 });
/** The oracle's constructed histories: where each edge shows for certain. */
const CONSTRUCTED: ReadonlyArray<{ name: string; steps: StepMessage[] }> = [
  {
    name: "a step's whitespace before a tool call, beside a kept message",
    steps: [
      { role: "user", content: ["a"] },
      ...BASE.slice(0, 4),
      { role: "assistant", content: [{ kind: "text", text: "\n\n" }, { kind: "call" }] },
    ],
  },
  {
    name: NOTHING,
    steps: [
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
    steps: [
      { role: "assistant", content: [{ kind: "text", text: "" }, { kind: "call" }] },
      { role: "assistant", content: [{ kind: "text", text: " " }] },
    ],
  },
];

const whitespaceProperty = property(stepsGen, (steps) => {
  const plan = resolveSteps(steps);
  const expected = stepModel(plan);
  const given = structuredClone(plan.messages);
  const returned = dropWhitespaceOnlyAssistantText(given);
  expect({ same: returned === given }, "whitespace drops keep identity: array").toEqual({
    same: expected.sameArray,
  });
  expect(outcomes(given, returned), "whitespace drops keep identity: messages").toEqual(
    expected.messages
  );
});

propTest(
  "dropWhitespaceOnlyAssistantText returns the same array when nothing changes, and keeps every message it leaves alone",
  { seed: SEED, maxRuns: 100 },
  CONSTRUCTED.reduce((p, construction) => p.example([construction.steps]), whitespaceProperty)
);

test("the generated and constructed step histories reach every state the law names", () => {
  const histories = [
    ...CONSTRUCTED.map((construction) => construction.steps),
    ...sample(stepsGen, { seed: SEED, count: 100 }).map((drawn) => drawn.value),
  ];
  const reached = new Set(histories.flatMap((steps) => [...stepReached(steps)]));
  expect(
    STEP_STATES.filter((state) => !reached.has(state)),
    "unreached states"
  ).toEqual([]);
});
