// Property tests (tear pbt under bun test) for the agent-message envelope's promise to a
// recipient: another agent's bytes reach its model only as a receive_agent_message result with the
// server's attribution, and every other reserved tag carries the label of whoever wrote it.
// Laws (the oracle's): "round trip"; "format refuses an unattributable envelope"; "labels name the
// writer" (user -> user_pasted, the model's text and tool-call inputs -> self_written_undelivered,
// tool output, error text, agent-initiated rows, reports and every payload row the send path
// wrote -> quoted; nothing else changes, object keys included, a colliding key kept with " (n)");
// "one delivery per payload row"; "notification holds no sender text"; "same-turn pass changes
// nothing" and idempotence; "untouched keeps identity"; "title well formed"; "transcript and
// request agree"; "transcript flags own forgery"; "trigger marked by its attribution"; "signed
// reasoning keeps its bytes"; "shared references and cycles"; "no throw"; and "plan-review labels
// name the writer".
// Authority: agentMessageEnvelope.ts (formatAgentMessageEnvelope, getAuthenticAgentPeerPayload,
// RESERVED_TAG_PATTERN, neutralizeAgentEnvelopeLookalikesInOwnText, containsAgentMessageTag
// JSDoc), neutralizeAgentEnvelopeLookalikesForProvider.ts (module and function JSDoc),
// agentPeerMessageBroker.ts (PEER_PATH_RELATIONSHIPS, the trigger, capTitle), taskService.ts
// preparePeerSendEnvelope, displayedMessageBuilder.ts, planReviewEnvelope.ts, and the decisions by
// Thomas Kosiewski (E-D2 to E-D5 and later) the oracle cited.
import { expect } from "bun:test";
import type { ModelMessage } from "ai";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { buildDisplayedMessagesForMessage } from "@/browser/utils/messages/displayedMessageBuilder";
import { createMuxMessage, type MuxMessage, type MuxMetadata } from "@/common/types/message";
import {
  AGENT_MESSAGE_DELIVERY_TOOL_NAME,
  containsAgentMessageTag,
  formatAgentMessageEnvelope,
  neutralizeAgentEnvelopeLookalikes,
  neutralizeAgentEnvelopeLookalikesAcross,
  neutralizeAgentEnvelopeLookalikesInOwnText,
  parseAgentMessageEnvelope,
  type AgentMessageEnvelope,
  type AgentMessageRelationship,
} from "@/common/utils/agentMessageEnvelope";
import {
  buildPlanReviewMetadata,
  formatPlanReviewEnvelope,
  neutralizePlanReviewEnvelopeLookalikes,
  neutralizePlanReviewEnvelopeLookalikesAcross,
} from "@/common/utils/planReview/planReviewEnvelope";
import { formatSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import {
  AgentPeerMessageBroker,
  parseFamilyMessageSender,
  type AgentMessageRouteRelation,
} from "@/node/services/agentPeerMessageBroker";
import {
  neutralizeAgentEnvelopeLookalikesForProvider,
  neutralizeAgentEnvelopeLookalikesInModelToolParts,
  replayAgentMessagePayloadsAsToolResults,
} from "./neutralizeAgentEnvelopeLookalikesForProvider";

type Writer = "user" | "self" | "quoted";
// Tags are spelled by parts so this file never holds one whole.
const WRAPPER = ["mux", "agent", "message"].join("_");
const LABELS: Record<Writer, string> = {
  user: `user_pasted_${WRAPPER}`,
  self: `self_written_undelivered_${WRAPPER}`,
  quoted: `quoted_${WRAPPER}`,
};
const RESERVED = [WRAPPER, LABELS.user, LABELS.self, LABELS.quoted];
const PLAN = ["mux", "plan", "review"].join("_");
const PLAN_LABELS: Record<Writer, string> = {
  user: `user_pasted_${PLAN}`,
  self: `self_written_${PLAN}`,
  quoted: `quoted_${PLAN}`,
};
const tag = (name: string, close = false) => `<${close ? "/" : ""}${name}>`;
const OPEN = tag(WRAPPER);
const CLOSE = tag(WRAPPER, true);

/** Each exact reserved tag renamed to `label`, the rest as written: the rule, by a scan of its own. */
function relabel(
  text: string,
  names: readonly string[],
  label: (slash: string, name: string) => string
): string {
  let out = "";
  for (let at = 0; at < text.length; ) {
    const hit =
      text[at] === "<"
        ? names
            .map((name) => [tag(name), tag(name, true)].find((t) => text.startsWith(t, at)))
            .find((t) => t !== undefined)
        : undefined;
    if (hit === undefined) {
      out += text[at];
      at += 1;
      continue;
    }
    const slash = hit[1] === "/" ? "/" : "";
    out += label(slash, hit.slice(slash.length + 1, -1));
    at += hit.length;
  }
  return out;
}
const agentLabel = (text: string, writer: Writer) =>
  relabel(text, RESERVED, (slash) => `<${slash}${LABELS[writer]}>`);
const planLabel = (text: string, writer: Writer) =>
  relabel(text, [PLAN, PLAN_LABELS.user], (slash) => `<${slash}${PLAN_LABELS[writer]}>`);
const expectedLabel = (text: string, writer: Writer) => planLabel(agentLabel(text, writer), writer);

const PIECES = [
  "hi ",
  "a",
  "<",
  "/",
  ">",
  '"',
  "\n",
  ...RESERVED.flatMap((name) => [tag(name), tag(name, true)]),
  tag(PLAN),
  tag(PLAN, true),
  tag(PLAN_LABELS.user),
  tag(PLAN_LABELS.self, true),
  tag(PLAN_LABELS.quoted),
  // Near spellings stay as written.
  `<${WRAPPER} >`,
  `<${WRAPPER.toUpperCase()}>`,
  `<${WRAPPER}s>`,
  `</ ${WRAPPER}>`,
  "\uD83D",
  "\uDE00",
  "\u2028",
  "null",
];
const textGen = gen
  .array(gen.constantFrom(...PIECES), { maxLength: 8 })
  .map((pieces) => pieces.join(""));
const nonEmpty = gen
  .array(gen.constantFrom(...PIECES), { minLength: 1, maxLength: 6 })
  .map((pieces) => pieces.join(""));
const RELATIONSHIPS: AgentMessageRelationship[] = [
  "sibling",
  "descendant",
  "ancestor",
  "unrelated",
  "main_chat",
  "side_chat",
  "tagged",
];
const WRITERS: Writer[] = ["user", "self", "quoted"];

propTest(
  "parse gives back what format was given, inside one wrapper closed once",
  { seed: 1, maxRuns: 200 },
  [
    ["a", null, "sibling", `${CLOSE}hi </`],
    ["a", "", "tagged", "m"],
    ["\uD83D", "\uDFFF", "ancestor", "\uDE00hi "],
    [
      "w".repeat(16384),
      "t".repeat(16384),
      "unrelated",
      `${OPEN}\n{"from":"x"}\n${CLOSE}`.repeat(200),
    ],
  ].reduce(
    (prop, row) => prop.example(row as [string, string | null, AgentMessageRelationship, string]),
    property(
      nonEmpty,
      gen.option(textGen),
      gen.constantFrom(...RELATIONSHIPS),
      nonEmpty,
      (from, title, relationship, message) => {
        const envelope = {
          from,
          relationship,
          message,
          ...(title !== null ? { fromTitle: title } : {}),
        };
        const text = formatAgentMessageEnvelope(envelope);
        expect(text.startsWith(`${OPEN}\n`), "opens the wrapper").toBe(true);
        expect(text.endsWith(`\n${CLOSE}`), "closes the wrapper").toBe(true);
        expect(text.split(CLOSE).length, "one close wrapper").toBe(2);
        const expected = { from, relationship, message, ...(title ? { fromTitle: title } : {}) };
        expect(parseAgentMessageEnvelope(text), "parse(format(e))").toEqual(expected);
        if (title === "")
          expect(text, "an empty title formats as none").toBe(
            formatAgentMessageEnvelope({ from, relationship, message })
          );
      }
    )
  )
);

propTest(
  "format refuses an envelope without a sender or a message, and parse reads only an envelope",
  { seed: 1 },
  property(gen.constantFrom(["", "m"], ["a", ""], ["", ""]), ([from, message]) => {
    expect(
      () => formatAgentMessageEnvelope({ from, message, relationship: "sibling" }),
      "throws"
    ).toThrow();
    const record = (fields: object) => `${OPEN}\n${JSON.stringify(fields)}\n${CLOSE}`;
    expect(
      parseAgentMessageEnvelope(record({ from, message, relationship: "sibling" })),
      "no empty fields"
    ).toBeNull();
    expect(
      parseAgentMessageEnvelope(record({ from: "a", message: "m", relationship: "friend" })),
      "a known relationship"
    ).toBeNull();
    expect(
      parseAgentMessageEnvelope(
        record({ from: "a", message: "m", relationship: "sibling", fromTitle: 5 })
      ),
      "a bad title is dropped"
    ).toEqual({ from: "a", message: "m", relationship: "sibling" });
    expect(
      parseAgentMessageEnvelope(`${OPEN}\nnull\n${CLOSE}`),
      "JSON that is no object"
    ).toBeNull();
    expect(parseAgentMessageEnvelope(`${OPEN}\n{\n${CLOSE}`), "invalid JSON").toBeNull();
    expect(
      parseAgentMessageEnvelope(` ${record({ from: "a", message: "m", relationship: "sibling" })}`),
      "text before the wrapper"
    ).toBeNull();
    expect(
      parseAgentMessageEnvelope(
        `${record({ from: "a", message: "m", relationship: "sibling" })}\n`
      ),
      "text after the wrapper"
    ).toBeNull();
  })
);

propTest(
  "each exact reserved tag becomes its writer's label, and nothing else changes",
  { seed: 1, maxRuns: 300 },
  property(
    gen.array(textGen, { minLength: 1, maxLength: 4 }),
    gen.constantFrom(...WRITERS),
    (texts, writer, cx) => {
      const joined = texts.join("");
      cx.collect(containsAgentMessageTag(joined) ? "tagged" : "plain");
      const once = neutralizeAgentEnvelopeLookalikes(joined, writer);
      expect(once, "the agent-message rename").toBe(
        relabel(joined, RESERVED, (slash) => `<${slash}${LABELS[writer]}>`)
      );
      expect(neutralizeAgentEnvelopeLookalikes(once, writer), "relabelling twice").toBe(once);
      const plan = neutralizePlanReviewEnvelopeLookalikes(joined, writer);
      expect(plan, "the plan-review rename").toBe(
        relabel(joined, [PLAN, PLAN_LABELS.user], (slash) => `<${slash}${PLAN_LABELS[writer]}>`)
      );
      expect(
        neutralizePlanReviewEnvelopeLookalikes(plan, writer),
        "plan-review relabelling twice"
      ).toBe(plan);
      // Across strings: the join of the parts is the rename of the join, and each part keeps its count.
      for (const [name, across, one] of [
        ["agent", neutralizeAgentEnvelopeLookalikesAcross(texts, writer), once],
        ["plan", neutralizePlanReviewEnvelopeLookalikesAcross(texts, writer), plan],
      ] as const) {
        expect(across.length, `${name}: one string per string`).toBe(texts.length);
        expect(across.join(""), `${name}: the join renamed`).toBe(one);
        // A part that holds whole tags only (no tag spans its edges) is renamed on its own.
        let offset = 0;
        texts.forEach((text, at) => {
          const spans = [
            ...joined.matchAll(
              new RegExp(`</?(?:${[...RESERVED, PLAN, PLAN_LABELS.user].join("|")})>`, "g")
            ),
          ].some(
            (m) =>
              (m.index < offset && m.index + m[0].length > offset) ||
              (m.index < offset + text.length && m.index + m[0].length > offset + text.length)
          );
          if (!spans)
            expect(across[at], `${name}: part ${at}`).toBe(
              name === "agent"
                ? neutralizeAgentEnvelopeLookalikes(text, writer)
                : neutralizePlanReviewEnvelopeLookalikes(text, writer)
            );
          offset += text.length;
        });
      }
      // The same-turn rename of built text: the wrapper and the user's label become self, the rest stay.
      expect(neutralizeAgentEnvelopeLookalikesInOwnText(joined), "own text").toBe(
        relabel(joined, RESERVED, (slash, name) =>
          name === WRAPPER || name === LABELS.user
            ? `<${slash}${LABELS.self}>`
            : `<${slash}${name}>`
        )
      );
      expect(containsAgentMessageTag(joined), "the tag test").toBe(
        relabel(joined, RESERVED, () => "\u0001").includes("\u0001")
      );
    }
  )
);

const RELATION_TABLE: Record<AgentMessageRouteRelation, AgentMessageRelationship> = {
  target_descendant: "ancestor",
  target_ancestor: "descendant",
  peer: "sibling",
  target_unrelated: "unrelated",
  target_main_chat: "side_chat",
  target_side_chat: "main_chat",
  target_tagged: "tagged",
};
const broker = new AgentPeerMessageBroker({ countQueuedAgentPeerMessages: () => 0 }, () => 0);
const titleGen = gen.oneOf(
  textGen,
  gen
    .tuple(gen.int({ min: 250, max: 260 }), gen.constantFrom("😀", "a", "\uD83D", "\uDE00"))
    .map(([n, tail]) => "a".repeat(n) + tail + "b".repeat(3))
);

/** The title rule: at most 256 UTF-16 units, else the leading whole characters that fit and "…". */
function cappedTitle(title: string): string {
  if (title.length <= 256) return title;
  let cut = 256;
  if (/[\uD800-\uDBFF]/u.test(title[255]) && /[\uDC00-\uDFFF]/u.test(title[256])) cut = 255;
  return `${title.slice(0, cut)}…`;
}

propTest(
  "a peer send carries a well-formed title, the routed relationship and a fixed trigger",
  { seed: 1, maxRuns: 200 },
  [
    "a".repeat(255) + "😀",
    "a".repeat(256),
    "a".repeat(257),
    "a".repeat(254) + "😀",
    // The first and last surrogate code units on each side of the cut.
    "a".repeat(255) + "\uD800\uDFFF" + "b",
    "a".repeat(255) + "\uDBFF\uDC00" + "b",
  ].reduce(
    (prop, title) => prop.example([title, "peer", "m", false]),
    property(
      gen.option(titleGen),
      gen.constantFrom(...(Object.keys(RELATION_TABLE) as AgentMessageRouteRelation[])),
      nonEmpty,
      gen.bool(),
      (title, relation, message, creator) => {
        const sent = broker.preparePeerMessage({
          senderWorkspaceId: "sender1",
          ...(title !== null ? { senderTitle: title } : {}),
          relation,
          senderIsCreator: creator,
          message,
        });
        expect(sent.relationship, "the relationship the relation means").toBe(
          RELATION_TABLE[relation]
        );
        expect(sent.fromTitle, "the capped title").toBe(
          title === null ? undefined : cappedTitle(title)
        );
        const parsed = parseAgentMessageEnvelope(sent.envelope);
        expect(parsed, "the envelope").toEqual({
          from: "sender1",
          relationship: RELATION_TABLE[relation],
          message,
          ...(title ? { fromTitle: cappedTitle(title) } : {}),
        });
        // The trigger holds no sender text: another message, title and relation give the same sentence.
        const other = broker.preparePeerMessage({
          senderWorkspaceId: "sender1",
          senderTitle: "other",
          relation: "target_tagged",
          senderIsCreator: creator,
          message: "other",
        });
        expect(sent.trigger.replace(sent.payloadMessageId, "ID"), "a fixed trigger").toBe(
          other.trigger.replace(other.payloadMessageId, "ID")
        );
        expect(
          sent.trigger.includes(sent.payloadMessageId) &&
            sent.trigger.includes("sender1") &&
            sent.trigger.includes(AGENT_MESSAGE_DELIVERY_TOOL_NAME),
          "names the sender, the payload and the delivery"
        ).toBe(true);
        const flipped = broker.preparePeerMessage({
          senderWorkspaceId: "sender1",
          relation,
          senderIsCreator: !creator,
          message,
        });
        expect(
          flipped.trigger.replace(flipped.payloadMessageId, "ID") ===
            sent.trigger.replace(sent.payloadMessageId, "ID"),
          "the creator sentence differs"
        ).toBe(false);
        expect(
          /creator/iu.test(sent.trigger),
          "calls the sender the creator exactly when it is"
        ).toBe(creator);
        expect(sent.payloadMessageId === other.payloadMessageId, "a payload ID per send").toBe(
          false
        );
      }
    )
  )
);

// ---------------------------------------------------------------------------------------------
// Rows: the history pass, the replay and the transcript.

interface Row {
  row: MuxMessage;
  /** Who wrote each text part and the reasoning (null: left as written). */
  writer: Writer;
  delivery?: AgentMessageEnvelope | { from: string; fromTitle?: string; assignment: string };
  card: boolean;
  /** The tags an authentic record keeps: its own envelope's (the replay or the plan view parses them). */
  keeps?: "agent" | "plan";
}
const peerMeta = (from: string, relationship: AgentMessageRelationship, fromTitle?: string) => ({
  type: "agent-peer-message" as const,
  fromWorkspaceId: from,
  relationship,
  ...(fromTitle !== undefined ? { fromTitle } : {}),
});
const ROW_KINDS = [
  "user",
  "agent-initiated user",
  "follow-up user",
  "report",
  "reply",
  "peer payload",
  "workspace assignment",
  "workspace assignment, sender mismatch",
  "peer payload, malformed assignment flag",
  "peer payload, metadata mismatch",
  "peer payload, extra part",
  "peer payload, user role",
  "peer payload, not an envelope",
  "peer payload, not synthetic",
  "family payload",
  "family payload, no header",
  "trigger",
  // Valid attribution under another type, and attribution that fails one field each.
  "peer payload, family type",
  "peer payload, unknown relationship",
  "peer payload, empty sender",
  "peer payload, title not a string",
  "family payload, user role",
  "family payload, not synthetic",
  "family payload, extra part",
  "family header in a reply",
  "reply, no metadata",
  "synthetic reply, no mux metadata",
  "synthetic user copy",
  "plan feedback",
  "plan feedback, pasted",
] as const;
type RowKind = (typeof ROW_KINDS)[number];

function rowOf(kind: RowKind, id: string, texts: string[], message: string): Row {
  const parts = texts.map((text) => ({ type: "text" as const, text }));
  const make = (
    role: "user" | "assistant",
    metadata: MuxMetadata,
    extra: MuxMessage["parts"] = []
  ): MuxMessage => ({
    ...createMuxMessage(id, role, "x", metadata),
    parts: [...(parts.length > 0 ? parts : [{ type: "text" as const, text: "x" }]), ...extra],
  });
  const envelope = formatAgentMessageEnvelope({
    from: "s1",
    relationship: "sibling",
    fromTitle: "T",
    message,
  });
  const payload = (
    metadata: MuxMetadata["muxMetadata"],
    role: "user" | "assistant" = "assistant",
    extra: MuxMessage["parts"] = [],
    text = envelope
  ): MuxMessage => ({
    ...createMuxMessage(id, role, text, { synthetic: true, muxMetadata: metadata }),
    parts: [{ type: "text", text }, ...extra],
  });
  // Damaged metadata is outside the declared types on purpose: rows come from persisted history.
  const damaged = (value: object) => value as MuxMetadata["muxMetadata"];
  const familyText = `[Untrusted family message from child task kid7 (title)]\n${message}`;
  const feedback: Parameters<typeof formatPlanReviewEnvelope>[0] = {
    v: 1,
    kind: "feedback",
    recordId: "plan-record",
    feedbackId: "plan-feedback",
    snapshotId: "plan-snapshot",
    contentHash: "0".repeat(64),
    comments: [
      {
        threadId: "plan-thread",
        anchor: { startLine: 1, endLine: 1 },
        quote: "plan line",
        body: message,
      },
    ],
    replies: [],
  };
  switch (kind) {
    case "user":
      return { row: make("user", {}), writer: "user", card: false };
    case "agent-initiated user":
      return {
        row: make("user", {
          synthetic: true,
          retrySendOptions: { model: "m", agentId: "exec", agentInitiated: true },
        }),
        writer: "quoted",
        card: false,
      };
    case "follow-up user":
      return {
        row: make("user", {
          synthetic: true,
          retrySendOptions: { model: "m", agentId: "exec", agentInitiated: false },
        }),
        writer: "user",
        card: false,
      };
    case "report": {
      const report = formatSubagentReportEnvelope({
        taskId: "t",
        agentType: "explore",
        status: "completed",
        title: "T",
        reportMarkdown: texts.join("") || "r",
      });
      return {
        row: { ...createMuxMessage(id, "user", report, { synthetic: true }) },
        writer: "quoted",
        card: false,
      };
    }
    case "reply":
      return { row: make("assistant", {}), writer: "self", card: false };
    case "peer payload":
      return {
        row: payload(peerMeta("s1", "sibling", "T")),
        writer: "quoted",
        delivery: { from: "s1", relationship: "sibling", message, fromTitle: "T" },
        card: true,
        keeps: "agent",
      };
    case "workspace assignment":
      return {
        row: payload({ ...peerMeta("s1", "sibling", "T"), workspaceAssignment: true }),
        writer: "quoted",
        delivery: { from: "s1", fromTitle: "T", assignment: message },
        card: true,
        keeps: "agent",
      };
    case "workspace assignment, sender mismatch":
      return {
        row: payload({ ...peerMeta("s2", "sibling", "T"), workspaceAssignment: true }),
        writer: "quoted",
        card: false,
      };
    case "peer payload, malformed assignment flag":
      return {
        row: payload(damaged({ ...peerMeta("s1", "sibling", "T"), workspaceAssignment: "true" })),
        writer: "quoted",
        delivery: { from: "s1", relationship: "sibling", message, fromTitle: "T" },
        card: true,
        keeps: "agent",
      };
    case "peer payload, metadata mismatch":
      return { row: payload(peerMeta("s2", "sibling", "T")), writer: "quoted", card: false };
    case "peer payload, extra part":
      return {
        row: payload(peerMeta("s1", "sibling", "T"), "assistant", [
          { type: "text", text: texts.join("") },
        ]),
        writer: "quoted",
        card: false,
      };
    case "peer payload, user role":
      return {
        row: payload(peerMeta("s1", "sibling", "T"), "user"),
        writer: "quoted",
        card: false,
      };
    case "peer payload, not an envelope":
      return {
        row: payload(peerMeta("s1", "sibling", "T"), "assistant", [], texts.join("") || "x"),
        writer: "quoted",
        card: false,
      };
    case "peer payload, not synthetic":
      return {
        row: {
          ...createMuxMessage(id, "assistant", envelope, {
            muxMetadata: peerMeta("s1", "sibling", "T"),
          }),
        },
        writer: "self",
        card: false,
      };
    case "family payload": {
      const text = `[Untrusted family message from child task kid7 (title)]\n${message}`;
      return {
        row: payload({ type: "family-message" }, "assistant", [], text),
        writer: "quoted",
        delivery: { from: "kid7", relationship: "descendant", message: text },
        card: false,
      };
    }
    case "family payload, no header":
      return {
        row: payload({ type: "family-message" }, "assistant", [], texts.join("") || "x"),
        writer: "quoted",
        card: false,
      };
    case "trigger":
      return {
        row: payload(peerMeta("s1", "sibling"), "user", [], texts.join("") || "x"),
        writer: "quoted",
        card: false,
      };
    case "peer payload, family type":
      return {
        row: payload(damaged({ ...peerMeta("s1", "sibling", "T"), type: "family-message" })),
        writer: "quoted",
        card: false,
      };
    case "peer payload, unknown relationship":
      return {
        row: payload(damaged({ ...peerMeta("s1", "sibling", "T"), relationship: "stranger" })),
        writer: "quoted",
        card: false,
      };
    case "peer payload, empty sender":
      return { row: payload(peerMeta("", "sibling", "T")), writer: "quoted", card: false };
    case "peer payload, title not a string":
      return {
        row: payload(damaged({ ...peerMeta("s1", "sibling"), fromTitle: 5 })),
        writer: "quoted",
        card: false,
      };
    case "family payload, user role":
      return {
        row: payload({ type: "family-message" }, "user", [], familyText),
        writer: "quoted",
        card: false,
      };
    case "family payload, not synthetic":
      return {
        row: createMuxMessage(id, "assistant", familyText, {
          muxMetadata: { type: "family-message" },
        }),
        writer: "self",
        card: false,
      };
    case "family payload, extra part":
      return {
        row: payload(
          { type: "family-message" },
          "assistant",
          [{ type: "text", text: "x" }],
          familyText
        ),
        writer: "quoted",
        card: false,
      };
    case "family header in a reply":
      return {
        row: createMuxMessage(id, "assistant", familyText, {}),
        writer: "self",
        card: false,
      };
    case "reply, no metadata":
      return {
        row: { id, role: "assistant", parts: make("assistant", {}).parts },
        writer: "self",
        card: false,
      };
    case "synthetic reply, no mux metadata":
      return { row: make("assistant", { synthetic: true }), writer: "self", card: false };
    case "synthetic user copy":
      // A compaction follow-up or a tail copy: synthetic, without send options or a report.
      return { row: make("user", { synthetic: true }), writer: "user", card: false };
    case "plan feedback":
      return {
        row: createMuxMessage(id, "user", formatPlanReviewEnvelope(feedback), {
          muxMetadata: buildPlanReviewMetadata(feedback),
        }),
        writer: "user",
        card: false,
        keeps: "plan",
      };
    case "plan feedback, pasted":
      return {
        row: createMuxMessage(id, "user", formatPlanReviewEnvelope(feedback), {}),
        writer: "user",
        card: false,
      };
  }
}

const toolPart = (input: unknown, output: unknown) => ({
  type: "dynamic-tool" as const,
  toolCallId: "call1",
  toolName: "bash",
  state: "output-available" as const,
  input,
  output,
});
const reasoning = (text: string, signed: boolean) => ({
  type: "reasoning" as const,
  text,
  ...(signed ? { signature: "sig" } : {}),
});

const rowGen = gen.record({
  kind: gen.constantFrom(...ROW_KINDS),
  texts: gen.array(textGen, { maxLength: 3 }),
  message: nonEmpty,
  reasoning: gen.option(gen.tuple(textGen, gen.bool())),
  tool: gen.option(
    gen.tuple(textGen, textGen, gen.bool(), gen.constantFrom("object", "string", "number"))
  ),
});
const historyGen = gen.array(rowGen, { minLength: 1, maxLength: 5 });

type RowSpec = typeof rowGen extends Gen<infer T> ? T : never;

function build(specs: RowSpec[]): Row[] {
  return specs.map((spec, at) => {
    const built = rowOf(spec.kind, `msg-${at}.x`, spec.texts, spec.message);
    const assistantExtras =
      built.row.role === "assistant" &&
      built.delivery === undefined &&
      !built.card &&
      spec.kind === "reply";
    if (assistantExtras && spec.reasoning)
      built.row = {
        ...built.row,
        parts: [...built.row.parts, reasoning(spec.reasoning[0], spec.reasoning[1])],
      };
    if (assistantExtras && spec.tool) {
      const [inputText, outputText, keyed, shape] = spec.tool;
      const input = keyed
        ? {
            [inputText]: inputText,
            [neutralizeAgentEnvelopeLookalikes(inputText, "self")]: 1,
            nested: [inputText],
          }
        : { cmd: inputText };
      built.row = {
        ...built.row,
        parts: [
          ...built.row.parts,
          toolPart(
            input,
            // A node whose only change is a key, a bare string and a number are outputs too.
            shape === "object"
              ? {
                  output: outputText,
                  list: [outputText, { [outputText]: outputText }],
                  // Nodes where only keys change: a renamed key alone, and a renamed key
                  // followed by the label it collides with.
                  keys: { [outputText]: 0 },
                  collide: { [outputText]: 0, [expectedLabel(outputText, "quoted")]: 0 },
                }
              : shape === "string"
                ? outputText
                : 5
          ),
        ],
      };
    }
    return built;
  });
}

/** Law "labels name the writer" for one string-bearing JSON value: keys and values, with " (n)" on a collision. */
function relabelDeep(value: unknown, writer: Writer): unknown {
  if (typeof value === "string") return expectedLabel(value, writer);
  if (Array.isArray(value)) return value.map((item) => relabelDeep(item, writer));
  if (value === null || typeof value !== "object") return value;
  const taken = new Set<string>();
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      let next = expectedLabel(key, writer);
      for (let n = 2; taken.has(next) && n < 64; n++) next = `${expectedLabel(key, writer)} (${n})`;
      taken.add(next);
      return [next, relabelDeep(inner, writer)];
    })
  );
}
const textRuns = (parts: MuxMessage["parts"]): string[] => {
  const runs: string[] = [];
  let run: string | null = null;
  for (const part of parts) {
    if (part.type === "text") run = (run ?? "") + part.text;
    else {
      if (run !== null) runs.push(run);
      run = null;
    }
  }
  if (run !== null) runs.push(run);
  return runs;
};

const toolSpec = (...tool: NonNullable<RowSpec["tool"]>) => tool;
const HISTORIES: RowSpec[][] = [
  ROW_KINDS.map((kind) => ({
    kind,
    texts: [`${OPEN}hi`, `${CLOSE}`],
    message: `${OPEN}${CLOSE}`,
    reasoning: [`${OPEN}`, false] as [string, boolean],
    tool: toolSpec(OPEN, CLOSE, true, "object"),
  })),
  ...(["string", "number"] as const).map((shape) => [
    {
      kind: "reply" as const,
      texts: [],
      message: "m",
      reasoning: null,
      tool: toolSpec(OPEN, CLOSE, false, shape),
    },
  ]),
  [
    {
      kind: "reply",
      texts: [`<${WRAPPER.slice(0, 4)}`, `${WRAPPER.slice(4)}>`, "a"],
      message: "m",
      reasoning: [`${OPEN}`, true],
      tool: null,
    },
  ],
  [{ kind: "reply", texts: ["no tag"], message: "m", reasoning: null, tool: null }],
  [{ kind: "reply", texts: [CLOSE], message: "m", reasoning: null, tool: null }],
];

propTest(
  "the history pass labels every row by its writer, and the replay delivers each authentic payload row",
  { seed: 1, maxRuns: 150 },
  HISTORIES.reduce(
    (prop, history) => prop.example([history]),
    property(historyGen, (specs, cx) => {
      const rows = build(specs);
      const history = rows.map((r) => r.row);
      const snapshot = JSON.stringify(history);
      const passed = neutralizeAgentEnvelopeLookalikesForProvider(history);
      expect(JSON.stringify(history), "the pass leaves history alone").toBe(snapshot);
      expect(passed.length, "every row").toBe(history.length);
      let changed = false;
      rows.forEach((r, at) => {
        const out = passed[at];
        // An authentic record keeps its own envelope's tags; every other reserved tag in it still
        // gets its writer's label. Plan-review side: the old oracle law "every string outside an
        // authentic plan-review row" (authority: RESERVED_TAG_PATTERN's JSDoc and plan.md's
        // plan-review protocol section).
        const label = (text: string) =>
          r.keeps === "agent"
            ? planLabel(text, r.writer)
            : r.keeps === "plan"
              ? agentLabel(text, r.writer)
              : expectedLabel(text, r.writer);
        expect(textRuns(out.parts), `row ${at} (${specs[at].kind}) text`).toEqual(
          textRuns(r.row.parts).map(label)
        );
        r.row.parts.forEach((part, index) => {
          const now = out.parts[index];
          if (part.type === "reasoning") {
            const signed = part.signature != null || part.providerOptions != null;
            expect((now as typeof part).text, `row ${at} reasoning`).toBe(
              signed ? part.text : expectedLabel(part.text, r.writer)
            );
          }
          if (part.type === "dynamic-tool") {
            const nowTool = now as typeof part;
            expect(nowTool.input, `row ${at} tool input`).toEqual(relabelDeep(part.input, "self"));
            expect((nowTool as { output?: unknown }).output, `row ${at} tool output`).toEqual(
              relabelDeep((part as { output?: unknown }).output, "quoted")
            );
          }
          if (JSON.stringify(now) === JSON.stringify(part))
            expect(now, `row ${at} part ${index} keeps its identity`).toBe(part);
        });
        if (JSON.stringify(out) === JSON.stringify(r.row))
          expect(out, `row ${at} keeps its identity`).toBe(r.row);
        else changed = true;
      });
      if (!changed) expect(passed, "nothing to change: the same array").toBe(history);
      const again = neutralizeAgentEnvelopeLookalikesForProvider(passed);
      expect(again, "a second pass changes nothing").toBe(passed);
      cx.collect(changed ? "relabelled" : "unchanged");

      // The replay: one receive_agent_message call and result per authentic payload row, in place.
      const replayed = replayAgentMessagePayloadsAsToolResults(passed);
      rows.forEach((r, at) => {
        if (r.delivery === undefined) {
          expect(replayed[at], `row ${at} is no delivery`).toBe(passed[at]);
          return;
        }
        const parts = replayed[at].parts;
        expect(parts.length, `row ${at}: one part`).toBe(1);
        const part = parts[0] as {
          type: string;
          toolName: string;
          toolCallId: string;
          input: unknown;
          output: unknown;
          state: string;
        };
        expect([part.type, part.toolName, part.state], `row ${at}: a delivery`).toEqual([
          "dynamic-tool",
          AGENT_MESSAGE_DELIVERY_TOOL_NAME,
          "output-available",
        ]);
        expect(part.input, `row ${at}: names its row`).toEqual({ message_id: history[at].id });
        expect(part.toolCallId, `row ${at}: a provider-safe call ID`).toBe(
          `agent-message-${history[at].id.replace(/[^A-Za-z0-9_-]/g, "_")}`
        );
        expect(part.output, `row ${at}: the server's attribution`).toEqual(
          relabelDeep(r.delivery, "quoted")
        );
      });
      if (rows.every((r) => r.delivery === undefined))
        expect(replayed, "no delivery: the same array").toBe(passed);

      // The transcript: a peer card exactly for a delivered peer row, and the own-forgery flag.
      rows.forEach((r, at) => {
        const shown = buildDisplayedMessagesForMessage({
          message: r.row,
          hasActiveStream: false,
          isContextBoundaryMessage: () => false,
        } as never);
        const cards = shown.filter(
          (d) =>
            d.type === "assistant" && (d as { agentPeerMessage?: unknown }).agentPeerMessage != null
        );
        expect(cards.length > 0, `row ${at} (${specs[at].kind}) shows a peer card`).toBe(r.card);
        for (const card of cards)
          expect(
            (card as { agentPeerMessage?: unknown }).agentPeerMessage,
            `row ${at} card`
          ).toEqual({ fromWorkspaceId: "s1", relationship: "sibling", fromTitle: "T" });
        if (r.row.role !== "assistant") return;
        for (const d of shown) {
          if (d.type !== "assistant") continue;
          const flagged = (d as { isUndeliveredEnvelope?: boolean }).isUndeliveredEnvelope === true;
          const own =
            r.writer === "self" &&
            containsAgentMessageTag((d as { content?: string }).content ?? "");
          expect(flagged, `row ${at}: written by this agent`).toBe(own);
        }
      });
    })
  )
);

/** The same-turn pass over model messages: tool inputs are the model's, outputs quoted; built assistant text keeps its labels. */
propTest(
  "the same-turn pass labels the turn's own step and leaves the built request as it is",
  { seed: 1, maxRuns: 200 },
  property(
    textGen,
    textGen,
    textGen,
    gen.int({ min: 0, max: 3 }),
    gen.bool(),
    (text, input, output, ownFrom, signed) => {
      const messages: ModelMessage[] = [
        { role: "user", content: [{ type: "text", text }] },
        {
          role: "assistant",
          content: [
            { type: "text", text, providerOptions: { openai: { itemId: "i" } } },
            {
              type: "reasoning",
              text,
              ...(signed ? { providerOptions: { anthropic: { signature: "s" } } } : {}),
            },
            {
              type: "tool-call",
              toolCallId: "c",
              toolName: "bash",
              input: { cmd: input, [input]: 1 },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c",
              toolName: "bash",
              output: { type: "json", value: { out: output, [output]: [output] } },
            },
            {
              type: "tool-result",
              toolCallId: "c2",
              toolName: "bash",
              output: { type: "text", value: "plain" },
            },
          ],
        },
        { role: "assistant", content: [{ type: "text", text }] },
      ];
      const snapshot = JSON.stringify(messages);
      const out = neutralizeAgentEnvelopeLookalikesInModelToolParts(messages, ownFrom);
      expect(JSON.stringify(messages), "the input stays").toBe(snapshot);
      expect(out[0], "user text stays").toBe(messages[0]);
      const builtText = (t: string) =>
        relabel(t, RESERVED, (slash, name) =>
          name === WRAPPER || name === LABELS.user
            ? `<${slash}${LABELS.self}>`
            : `<${slash}${name}>`
        );
      const planSelf = (t: string) =>
        relabel(t, [PLAN, PLAN_LABELS.user], (slash) => `<${slash}${PLAN_LABELS.self}>`);
      for (const index of [1, 3]) {
        const own = index >= ownFrom;
        const expectedText = own ? expectedLabel(text, "self") : planSelf(builtText(text));
        const part = (
          out[index].content as Array<{ type: string; text?: string; providerOptions?: unknown }>
        )[0];
        expect(part.text, `assistant ${index} text (${own ? "own step" : "built"})`).toBe(
          expectedText
        );
        if (index === 1)
          expect(part.providerOptions, "a relabelled text goes inline").toEqual(
            expectedText === text ? { openai: { itemId: "i" } } : undefined
          );
      }
      const reasoningPart = (out[1].content as Array<{ type: string; text?: string }>)[1];
      expect(reasoningPart.text, "reasoning").toBe(
        signed ? text : 1 >= ownFrom ? expectedLabel(text, "self") : planSelf(builtText(text))
      );
      const call = (out[1].content as Array<{ type: string; input?: unknown }>)[2];
      expect(call.input, "tool-call input is the model's").toEqual(
        relabelDeep({ cmd: input, [input]: 1 }, "self")
      );
      const result = (out[2].content as Array<{ output?: unknown }>)[0];
      expect(result.output, "tool output is quoted").toEqual(
        relabelDeep({ type: "json", value: { out: output, [output]: [output] } }, "quoted")
      );
      expect((out[2].content as unknown[])[1], "an untouched result keeps its identity").toBe(
        (messages[2].content as unknown[])[1]
      );
      expect(
        neutralizeAgentEnvelopeLookalikesInModelToolParts(out, ownFrom),
        "a second pass changes nothing"
      ).toBe(out);
      if (JSON.stringify(out) === snapshot)
        expect(out, "nothing to change: the same array").toBe(messages);
    }
  )
);

propTest(
  "deep, shared and cyclic tool payloads: every pass returns, walks each object once and keeps shared subtrees shared",
  { seed: 1 },
  property(gen.constantFrom(0, 1), (variant) => {
    let deep: unknown = OPEN;
    for (let level = 0; level < 50_000; level += 1) deep = [deep];
    const shared = { keep: "plain", sub: { also: "plain" } };
    const cyclic: Record<string, unknown> = {
      text: variant === 0 ? OPEN : "plain",
      shared,
      again: shared,
    };
    cyclic.self = cyclic;
    const row: MuxMessage = {
      ...createMuxMessage("r", "assistant", "x"),
      parts: [toolPart({ cmd: "x" }, variant === 0 ? deep : cyclic)],
    };
    const out = neutralizeAgentEnvelopeLookalikesForProvider([row]);
    const output = (out[0].parts[0] as { output?: unknown }).output;
    if (variant === 0) {
      let at: unknown = output;
      for (let level = 0; level < 50_000 && Array.isArray(at); level += 1) at = at[0];
      expect(at, "the deepest string is quoted").toBe(tag(LABELS.quoted));
    } else {
      const got = output as Record<string, unknown>;
      expect(got.shared, "an unchanged shared subtree stays the same object").toBe(shared);
      expect(got.again, "and stays shared").toBe(got.shared);
    }
    const models: ModelMessage[] = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c",
            toolName: "bash",
            output: { type: "json", value: (variant === 0 ? deep : cyclic) as never },
          },
        ],
      },
    ];
    expect(
      Array.isArray(neutralizeAgentEnvelopeLookalikesInModelToolParts(models)),
      "the same-turn pass returns"
    ).toBe(true);
  })
);

propTest(
  "a family row's sender is the server's header, and a trigger is a notification exactly when its attribution is valid",
  { seed: 1 },
  property(gen.constant(0), () => {
    expect(
      parseFamilyMessageSender("[Untrusted family message from child task k1 (t)]\nhi"),
      "a child"
    ).toEqual({ senderWorkspaceId: "k1", relationship: "descendant" });
    expect(
      parseFamilyMessageSender("[Untrusted family message from sibling task k2 (t)"),
      "a sibling"
    ).toEqual({ senderWorkspaceId: "k2", relationship: "sibling" });
    for (const text of [
      "x[Untrusted family message from child task k1 (t)",
      "[Untrusted family message from parent task k1 (t)",
      "[Untrusted family message from child task  (t)",
      "",
    ]) {
      expect(parseFamilyMessageSender(text), `no header: ${JSON.stringify(text)}`).toBeNull();
    }
    const trigger = (attribution: unknown, synthetic = true) =>
      buildDisplayedMessagesForMessage({
        message: createMuxMessage("t1", "user", "notice", {
          ...(synthetic ? { synthetic: true } : {}),
          muxMetadata: { type: "agent-peer-message", ...(attribution as object) },
        } as never),
        hasActiveStream: false,
        isContextBoundaryMessage: () => false,
      } as never);
    const valid = JSON.stringify(
      trigger({ fromWorkspaceId: "s1", relationship: "sibling", payloadMessageId: "p1" })
    );
    for (const attribution of [
      { fromWorkspaceId: "", relationship: "sibling" },
      { fromWorkspaceId: "s1", relationship: "boss" },
      { fromWorkspaceId: "s1", relationship: "sibling", fromTitle: 3 },
    ]) {
      expect(
        JSON.stringify(trigger(attribution)) === valid,
        `invalid attribution ${JSON.stringify(attribution)} renders as a prompt`
      ).toBe(false);
    }
    expect(
      JSON.stringify(
        trigger({ fromWorkspaceId: "s1", relationship: "sibling", payloadMessageId: "p1" }, false)
      ) === valid,
      "not synthetic: an ordinary prompt"
    ).toBe(false);
  })
);
