// Property test (tear pbt under bun test) of the chat.jsonl row shape and of the provider
// locator's plain-row fast path, both in memory: no file, no service.
//
// Laws, ported from the history-row-shape and history-plain-row-fast-path oracle laws (adopted by
// the operator, 2026-12-16, Option A, decisions 6 and 9, with this exact text):
// - "For every JSON value, isReadableHistoryMessage accepts it exactly when it is a plain object
//   whose id is a string, whose role reads as user, assistant or system (a legacy one-element
//   array of one counts), whose metadata is absent or a plain object, and whose parts the message
//   schema's parts accept." Authority: isReadableHistoryMessage's doc and its legacy-role
//   comment. Limit: part validity is decided by MuxMessageSchema, which the check calls.
// - "For every row the history row generator writes and every split of its bytes,
//   readPlainHistoryRow returns either null or the message classifyHistoryScanRow returns for the
//   same text, never a durable boundary or a manual reset." Authority: readPlainHistoryRow's doc
//   (points 1-6) and readBufferedRow (fast path first, the full classifier when it declines);
//   historyScanner.plainRow.test.ts. Not ported: the law's work bound (no more work than the
//   unmodified code), which only the gap check could judge.
// - every history read parses a line by parseHistoryRow's rule: trim() (so a BOM, NBSP, U+2028 or
//   U+3000 around a row keeps it a row, U+200B does not), then JSON.parse, then the shape above
//   (decision by Thomas Kosiewski, 2026-12-05, H-DQ1 B and H-DQ2 A).
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import { isDurableContextBoundaryMarker } from "@/common/utils/messages/compactionBoundary";
import { isManualHistoryReset } from "@/common/utils/messages/contextWindows";
import {
  classifyHistoryScanRow,
  isReadableHistoryMessage,
  parseHistoryRow,
  readPlainHistoryRow,
} from "./historyScanner";
import { generateRows, mulberry32 } from "./historyScanner.generator.testHarness";

const SEED = 1;

/** A plain object: `{}` or `Object.create(null)`; never an array or another instance. */
function plain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The documented shape, field by field. */
function readable(value: unknown): boolean {
  if (!plain(value)) return false;
  if (typeof value.id !== "string") return false;
  if (!["user", "assistant", "system"].includes(String(value.role))) return false;
  if (value.metadata !== undefined && !plain(value.metadata)) return false;
  return MuxMessageSchema.shape.parts.safeParse(value.parts).success;
}

const ABSENT = Symbol("absent");
const IDS: readonly unknown[] = [ABSENT, "row-1", "", 7, null];
const ROLES: readonly unknown[] = [
  ABSENT,
  "user",
  "assistant",
  "system",
  "tool",
  "User",
  ["user"],
  ["user", "assistant"],
  1,
];
const METADATA: readonly unknown[] = [ABSENT, { historySequence: 1 }, {}, null, [], "x", 0];
const PARTS: readonly unknown[] = [
  ABSENT,
  [{ type: "text", text: "hi" }],
  [],
  [{ type: "text" }],
  "hi",
  { type: "text", text: "hi" },
];
const KINDS = ["object", "null-prototype", "array", "null", "string", "number"] as const;

interface ShapePlan {
  kind: (typeof KINDS)[number];
  id: number;
  role: number;
  metadata: number;
  parts: number;
}

function valueOf(plan: ShapePlan): unknown {
  const fields: Record<string, unknown> = {};
  const set = (name: string, choice: unknown) => {
    if (choice !== ABSENT) fields[name] = structuredClone(choice);
  };
  set("id", IDS[plan.id]);
  set("role", ROLES[plan.role]);
  set("metadata", METADATA[plan.metadata]);
  set("parts", PARTS[plan.parts]);
  switch (plan.kind) {
    case "object":
      return fields;
    case "null-prototype":
      return Object.assign(Object.create(null) as object, fields);
    case "array":
      return Object.assign([], fields);
    case "null":
      return null;
    case "string":
      return "row";
    case "number":
      return 1;
  }
}

const index = (list: readonly unknown[]) => gen.int({ min: 0, max: list.length - 1 });
const shapePlan = gen.record({
  kind: gen.oneOf(
    gen.constant("object" as const),
    gen.constant("object" as const),
    gen.constant("object" as const),
    gen.constantFrom(...KINDS)
  ),
  id: index(IDS),
  role: index(ROLES),
  metadata: index(METADATA),
  parts: index(PARTS),
});

propTest(
  "isReadableHistoryMessage accepts exactly the documented row shape",
  { seed: SEED, maxRuns: 400 },
  property(shapePlan, (plan, cx) => {
    const value = valueOf(plan);
    const owed = readable(value);
    cx.collect(owed ? "readable" : "unreadable");
    expect(isReadableHistoryMessage(value), "row shape").toBe(owed);
  })
    .example([{ kind: "object", id: 1, role: 1, metadata: 1, parts: 1 }])
    .example([{ kind: "object", id: 1, role: 6, metadata: 0, parts: 2 }])
    .example([{ kind: "null-prototype", id: 1, role: 3, metadata: 2, parts: 1 }])
    .example([{ kind: "object", id: 1, role: 2, metadata: 3, parts: 1 }])
);

// Characters around a row: JSON.parse accepts the first four; trim() strips all but U+200B.
const WRAPS = [
  { text: "", trimmed: true },
  { text: " ", trimmed: true },
  { text: "\t", trimmed: true },
  { text: "\r", trimmed: true },
  { text: "\ufeff", trimmed: true },
  { text: "\u00a0", trimmed: true },
  { text: "\u2028", trimmed: true },
  { text: "\u3000", trimmed: true },
  { text: "\v", trimmed: true },
  { text: "\f", trimmed: true },
  { text: "\u200b", trimmed: false },
] as const;

propTest(
  "parseHistoryRow reads a line as trim(), JSON.parse, then the row shape",
  { seed: SEED, maxRuns: 300 },
  property(shapePlan, index(WRAPS), index(WRAPS), gen.bool(), (plan, before, after, torn, cx) => {
    const value = valueOf(plan);
    const json = JSON.stringify(value) ?? "null";
    const body = torn ? json.slice(0, Math.max(1, json.length - 2)) : json;
    const line = `${WRAPS[before].text}${body}${WRAPS[after].text}`;
    let parsed: unknown;
    let parses = true;
    try {
      parsed = JSON.parse(body);
    } catch {
      parses = false;
    }
    const owed = WRAPS[before].trimmed && WRAPS[after].trimmed && parses && readable(parsed);
    cx.collect(owed ? "a row" : "no row");
    const row = parseHistoryRow(line);
    expect(row !== null, "a line is a row exactly by the row rule").toBe(owed);
    if (row !== null) expect(row.id, "the row keeps its id").toBe((parsed as { id: string }).id);
  }).example([{ kind: "object", id: 1, role: 1, metadata: 1, parts: 1 }, 4, 7, false])
);

const freshProbe = () => ({ resetProbe: "", resetStage: 0 as const, possibleReset: false });

/** The row's bytes as readBufferedRow holds them: segments in arrival (reverse file) order. */
function segmentsOf(bytes: Buffer, cuts: readonly [number, number]): Buffer[] {
  const [a, b] = cuts
    .map((cut) => Math.floor((cut / 1000) * (bytes.length + 1)))
    .sort((x, y) => x - y);
  return [bytes.subarray(b), bytes.subarray(a, b), bytes.subarray(0, a)];
}

propTest(
  "readPlainHistoryRow returns null or the full classifier's message, never a boundary or a reset",
  { seed: SEED, maxRuns: 40 },
  property(
    gen.int({ min: 1, max: 1_000_000 }),
    gen.tuple(gen.int({ min: 0, max: 1000 }), gen.int({ min: 0, max: 1000 })),
    (seed, cuts, cx) => {
      for (const row of generateRows(mulberry32(seed), { oversized: false, adversarial: true })) {
        const bytes = Buffer.from(row);
        const text = bytes.toString("utf8");
        const fast = readPlainHistoryRow(text, segmentsOf(bytes, cuts), bytes.length);
        cx.collect(fast === null ? "a row declined" : "a row taken");
        if (fast === null) continue;
        expect(typeof fast, "the fast path returns null or a message").toBe("object");
        expect(
          isDurableContextBoundaryMarker(fast) || isManualHistoryReset(fast, false),
          "the fast path never takes a boundary or a reset"
        ).toBe(false);
        expect(fast, "the fast path returns the classifier's message").toEqual(
          classifyHistoryScanRow(text, freshProbe())!
        );
      }
    }
  )
    .example([1, [250, 750]])
    // Both outcomes must occur, or the property judges nothing (a fast path that declines every
    // row passes every assertion above).
    .cover("a row taken", 0)
    .cover("a row declined", 0)
);
