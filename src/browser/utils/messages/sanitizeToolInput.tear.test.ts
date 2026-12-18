// Property tests (tear pbt under bun test) of the identity promise of sanitizeToolInputs, ported
// from the stepTransformIdentity oracle (@tanstack/oracles), law "tool inputs keep identity".
//
// For every message list, sanitizeToolInputs returns, at each index, the same row object when that
// row is not an assistant row with a dynamic-tool part whose input is not a plain object, and
// otherwise a new row whose parts are the old parts with each such input replaced by {}. It never
// modifies its input. The edges: a user row's tool part keeps its input, whatever it is.
// Authority: decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-16 (Q10): adopt identity law
// Q-B; sanitizeToolInputs' JSDoc ("New array with sanitized messages (original messages are not
// modified)"). A caller tells "nothing changed" by identity: prepareStep then adds no `messages`.
// Limits: part identity inside a changed row is not judged, only its value. A tool part with no
// input is not generated (undefined is no plain data a trace can record). What reaches the provider
// belongs to requestPrefixParity.tear.test.ts.
//
// The model reads the history's names alone (which inputs are plain objects: an object with a
// field, the empty object; which are not: an array, null, a string, a number, a boolean) and writes
// the owed row from the given one. The driver hands production a deep copy of the plan, so the plan
// stays the model's untouched witness, and records plain data: per index, whether production
// returned the object it was given and the returned row when it did not, and the given list after
// the call. Grammar: up to six user or assistant rows of up to six parts each (text, reasoning or
// dynamic-tool with any of the seven inputs); user rows with tool parts show a role check, assistant
// rows with object inputs only show identity; the empty list and the empty row are included.
import { expect, test } from "bun:test";
import { gen, property, sample, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { MuxMessage, MuxToolPart } from "@/common/types/message";
import { sanitizeToolInputs } from "./sanitizeToolInput";

const SEED = 1;

/** What a row became: the given object, or a new one with this value. */
type Outcome<T> = { same: true } | { same: false; value: T };

/** The observed outcome per index: identity first, the value only of a new row. */
const outcomes = <T>(given: readonly T[], returned: readonly T[]): Array<Outcome<T>> =>
  returned.map((value, index) =>
    value === given[index] ? { same: true } : { same: false, value: structuredClone(value) }
  );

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
const INPUT_KINDS: readonly InputKind[] = [
  "object",
  "empty",
  "array",
  "null",
  "string",
  "number",
  "boolean",
];
const PLAIN_INPUTS: ReadonlySet<InputKind> = new Set<InputKind>(["object", "empty"]);
const NON_OBJECT_INPUTS = INPUT_KINDS.filter((kind) => !PLAIN_INPUTS.has(kind));

type RowPart = { kind: "text" } | { kind: "reasoning" } | { kind: "tool"; input: InputKind };
interface Row {
  role: "user" | "assistant";
  parts: RowPart[];
}
interface SanitizePlan {
  rows: readonly Row[];
  messages: MuxMessage[];
}

const rowPartGen: Gen<RowPart> = gen.oneOf(
  gen.constant<RowPart>({ kind: "text" }),
  gen.constant<RowPart>({ kind: "reasoning" }),
  gen.constantFrom(...INPUT_KINDS).map((input): RowPart => ({ kind: "tool", input }))
);
const rowGen: Gen<Row> = gen.record({
  role: gen.constantFrom<Row["role"]>("user", "assistant"),
  parts: gen.array(rowPartGen, { maxLength: 6 }),
});
const rowsGen: Gen<Row[]> = gen.array(rowGen, { maxLength: 6 });

function muxPart(part: RowPart, id: string): MuxMessage["parts"][number] {
  if (part.kind === "text") return { type: "text", text: "listing" };
  if (part.kind === "reasoning") return { type: "reasoning", text: "thinking" };
  const toolPart: MuxToolPart = {
    type: "dynamic-tool",
    toolCallId: id,
    toolName: "bash",
    state: "output-available",
    input: structuredClone(TOOL_INPUTS[part.input]),
    output: { exitCode: 0 },
  };
  return toolPart;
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

/** The owed outcome per row, and the given list as it must be after the call. */
function sanitizeModel(plan: SanitizePlan): {
  rows: Array<Outcome<MuxMessage>>;
  input: MuxMessage[];
} {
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
const SANITIZE_STATES = [SANITIZED, KEPT_OBJECTS, USER_TOOL, ...NON_OBJECT_INPUTS.map(inputState)];

function* sanitizeReached(rows: readonly Row[]): Iterable<string> {
  for (const row of rows) {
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
/** The base each construction is built on, as the oracle built them on one generated history. */
const [{ value: BASE }] = sample(rowsGen, { seed: SEED, count: 1 });
/** The oracle's constructed histories: where each edge shows for certain. */
const CONSTRUCTED: ReadonlyArray<{ name: string; rows: Row[] }> = [
  {
    name: "an assistant row with every input that is no object",
    rows: [
      ...BASE.slice(0, 4),
      { role: "assistant", parts: [{ kind: "text" }, ...NON_OBJECT_INPUTS.map(tool)] },
    ],
  },
  {
    name: KEPT_OBJECTS,
    rows: [
      { role: "assistant", parts: [{ kind: "reasoning" }, tool("object"), tool("empty")] },
      ...BASE.slice(0, 4),
    ],
  },
  {
    name: USER_TOOL,
    rows: [...BASE.slice(0, 4), { role: "user", parts: [tool("string"), tool("array")] }],
  },
];

const toolInputsProperty = property(rowsGen, (rows) => {
  const plan = resolveRows(rows);
  const expected = sanitizeModel(plan);
  const given = structuredClone(plan.messages);
  const returned = sanitizeToolInputs(given);
  expect(outcomes(given, returned), "tool inputs keep identity: rows").toEqual(expected.rows);
  expect(structuredClone(given), "tool inputs keep identity: input unmodified").toEqual(
    expected.input
  );
});

propTest(
  "sanitizeToolInputs returns each row it has nothing to change as the same object, and never modifies its input",
  { seed: SEED, maxRuns: 100 },
  CONSTRUCTED.reduce((p, construction) => p.example([construction.rows]), toolInputsProperty)
);

test("the generated and constructed tool-input histories reach every state the law names", () => {
  const histories = [
    ...CONSTRUCTED.map((construction) => construction.rows),
    ...sample(rowsGen, { seed: SEED, count: 100 }).map((drawn) => drawn.value),
  ];
  const reached = new Set(histories.flatMap((rows) => [...sanitizeReached(rows)]));
  expect(
    SANITIZE_STATES.filter((state) => !reached.has(state)),
    "unreached states"
  ).toEqual([]);
});
