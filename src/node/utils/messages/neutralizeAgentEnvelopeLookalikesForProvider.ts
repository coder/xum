import {
  AGENT_MESSAGE_DELIVERY_TOOL_NAME,
  getAuthenticAgentPeerPayload,
  isAgentMessageSendRow,
  isFamilyMessagePayloadRow,
  neutralizeAgentEnvelopeLookalikes,
  neutralizeAgentEnvelopeLookalikesAcross,
  neutralizeAgentEnvelopeLookalikesInOwnText,
  type AgentEnvelopeLookalikeSource,
} from "@/common/utils/agentMessageEnvelope";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import {
  getAuthenticPlanReviewRecord,
  neutralizePlanReviewEnvelopeLookalikes,
  neutralizePlanReviewEnvelopeLookalikesAcross,
} from "@/common/utils/planReview/planReviewEnvelope";
import type { MuxMessage, MuxTextPart, MuxToolPart } from "@/common/types/message";
import { parseFamilyMessageSender } from "@/node/services/agentPeerMessageBroker";
import type {
  AssistantModelMessage,
  ModelMessage,
  TextPart,
  ToolCallPart,
  ToolModelMessage,
  ToolResultPart,
} from "ai";

/**
 * Rewrite `<mux_agent_message>` and `<mux_plan_review>` lookalike tags before the provider
 * request.
 *
 * Why: the system prompt classifies transcript rows wrapped in these tags as protocol messages
 * (untrusted agent peer messages; the user's structured plan feedback). Authentic envelopes are
 * authored exclusively by their server send paths — peer messages as assistant-role synthetic
 * pre-turn rows carrying valid `agent-peer-message` metadata, plan feedback as user rows carrying
 * `plan-review` metadata that matches the envelope. Any other occurrence is user-pasted text
 * (which must keep user authority), model-emitted text (which must not be able to forge a
 * protocol message into its own later context), or text a tool result or another agent quotes.
 * Rewriting every non-authentic row makes the exact wrapper server-controlled provenance, and each
 * rename names that source (AgentEnvelopeLookalikeSource).
 *
 * Notes:
 * - Request-only: does not mutate persisted history/UI.
 * - Scope: text parts of user and assistant rows that are not authentic payload rows, each run
 *   of adjacent ones renamed as the one string the request joins (renameTextRuns), plus
 *   string-bearing tool parts (input/output/errorText). Tool results carry attacker-controlled
 *   repository content (file_read, bash, ...), so a wrapper inside them must be neutralized too
 *   or repository text could masquerade as a protocol message in provider tool content.
 */
export function neutralizeAgentEnvelopeLookalikesForProvider(messages: MuxMessage[]): MuxMessage[] {
  let didChange = false;

  const result = messages.map((msg) => {
    const isAuthenticPeerRow = getAuthenticAgentPeerPayload(msg) != null;

    // Plan feedback is authentic only when the row's `plan-review` metadata and its single
    // envelope text part describe the same record (getAuthenticPlanReviewRecord); a row that
    // fails that cross-check is treated like any pasted text.
    const isAuthenticPlanReviewRow = getAuthenticPlanReviewRecord(msg) !== null;
    const source = textSourceOf(msg);

    const renamedTextParts = renameTextRuns(msg.parts, (texts) => {
      let next = texts;
      if (!isAuthenticPeerRow) next = neutralizeAgentEnvelopeLookalikesAcross(next, source);
      if (!isAuthenticPlanReviewRow) {
        next = neutralizePlanReviewEnvelopeLookalikesAcross(next, source);
      }
      return next;
    });

    let msgChanged = false;
    const nextParts = renamedTextParts.map((part, index) => {
      if (part.type === "text") {
        if (part !== msg.parts[index]) msgChanged = true;
        return part;
      }
      if (part.type === "reasoning") {
        // Signed reasoning keeps its bytes: the provider checks the signature over them (E-D2).
        if (part.signature != null || part.providerOptions != null) return part;
        const text = neutralizeString(part.text, source);
        if (text === part.text) return part;
        msgChanged = true;
        return { ...part, text };
      }
      // A tool part's input, output and error text are provider-bound; a file part has none of
      // these fields, so it keeps its identity. Tool parts are treated as an opaque record here:
      // the string-bearing payload fields are provider-bound JSON whose precise shape varies per
      // tool state, so read them through an unknown-first boundary instead of asserting across
      // unrelated part shapes.
      const record: Record<string, unknown> = toRecord(part);
      let partChanged = false;
      const overrides: Record<string, unknown> = {};
      for (const key of ["input", "output", "errorText"] as const) {
        const neutralized = neutralizeStringsDeep(record[key], toolFieldSource(key));
        if (neutralized !== record[key]) {
          overrides[key] = neutralized;
          partChanged = true;
        }
      }
      if (!partChanged) {
        return part;
      }
      msgChanged = true;
      // Merge in record space, then narrow back through the same unknown-first boundary the
      // reads used: only string contents changed, so the part keeps its runtime shape.
      const merged: Record<string, unknown> = { ...record, ...overrides };
      return merged as typeof part;
    });

    if (!msgChanged) {
      return msg;
    }
    didChange = true;
    return { ...msg, parts: nextParts };
  });

  return didChange ? result : messages;
}

/**
 * `parts` with each run of adjacent text parts renamed as one string, the rest as given. The
 * stream persists a reply one text part per delta, and the request joins such a run into one
 * text (sanitizeAssistantModelMessages), so a rename that saw each part alone would let a tag
 * the deltas split reach the provider whole. A part whose text stays the same keeps its identity.
 */
function renameTextRuns(
  parts: MuxMessage["parts"],
  rename: (texts: readonly string[]) => readonly string[]
): MuxMessage["parts"] {
  const next = [...parts];
  let run: MuxTextPart[] = [];
  // The run just before `end`, the first part after it or the row's end; an empty run is a no-op.
  const renameRun = (end: number) => {
    const texts = rename(run.map((part) => part.text));
    for (const [offset, part] of run.entries()) {
      const text = texts[offset];
      if (text !== part.text) next[end - run.length + offset] = { ...part, text };
    }
    run = [];
  };
  for (const [index, part] of parts.entries()) {
    if (part.type === "text") run.push(part);
    else renameRun(index);
  }
  renameRun(parts.length);
  return next;
}

/**
 * Who wrote a row's text. A row an agent-message send wrote holds another agent's bytes; any
 * other assistant row is the model's own reply.
 */
function textSourceOf(msg: MuxMessage): AgentEnvelopeLookalikeSource {
  if (isAgentMessageSendRow(msg)) return "quoted";
  if (msg.role === "user") return isAgentSourcedUserRow(msg) ? "quoted" : "user";
  return "self";
}

/**
 * A user row that carries another agent's bytes: a send an agent started (progress updates,
 * monitor wakes) or a sub-agent's report (the UI's own test, synthetic plus a report envelope,
 * which survives tail and side-chat copies). `synthetic` alone is not enough: a compaction
 * follow-up re-sends what the user typed as a synthetic row, and so does a preserved tail copy.
 * Send provenance decides before report syntax: sendMessage writes retrySendOptions on every row
 * it persists and a report row is appended without it, so a follow-up that re-sends a report the
 * user pasted stays the user's. A tail copy keeps neither, so a copied report stays quoted.
 */
function isAgentSourcedUserRow(msg: MuxMessage): boolean {
  const sendOptions = msg.metadata?.retrySendOptions;
  return (
    msg.metadata?.synthetic === true &&
    (sendOptions != null
      ? sendOptions.agentInitiated === true
      : msg.parts.some(
          (part) => part.type === "text" && parseSubagentReportEnvelope(part.text) != null
        ))
  );
}

/**
 * Replay authentic agent-message payload rows (peer and family messages) to the model as the
 * result of a `receive_agent_message` call that Xum makes. Request-only: the persisted row, the
 * transcript card and the fixed zero-peer-byte trigger stay as they are.
 *
 * Why: as assistant text, the model reads another agent's message as text it wrote itself and
 * continues that pattern: a sender waiting for replies wrote the next reply as its own envelope
 * (GLM-5.3-Flash: 5 of 8 runs; a line saying Xum inserted the row did not help, 4 of 8, and the
 * model copied the line too), which the user then read as a delivery. The user role stops that
 * but gives the sender's bytes the user's authority. A tool result is the channel models are
 * trained to read as external data they did not write, with no user authority (0 of 8). The
 * model cannot produce one: calling the tool itself only gets the SDK's unavailable-tool error,
 * after which the model reported that it was still waiting (16 of 16).
 *
 * The result is a JSON object, not the wrapper text: the role and tool name mark provenance, and
 * the same-turn neutralizer (neutralizeAgentEnvelopeLookalikesInModelToolParts) rewrites the
 * wrapper in every tool result before each later step, which would change the replayed prefix.
 * Neutralizing the fields here keeps them identical across steps.
 */
export function replayAgentMessagePayloadsAsToolResults(messages: MuxMessage[]): MuxMessage[] {
  let didChange = false;
  const result = messages.map((msg) => {
    const delivery = readAgentMessageDelivery(msg);
    if (delivery == null) return msg;
    didChange = true;
    const toolPart: MuxToolPart = {
      type: "dynamic-tool",
      // Provider tool-call IDs allow only [A-Za-z0-9_-] (Anthropic); row IDs are generated but
      // come from persisted history.
      toolCallId: `agent-message-${msg.id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
      toolName: AGENT_MESSAGE_DELIVERY_TOOL_NAME,
      state: "output-available",
      input: { message_id: msg.id },
      output: neutralizeStringsDeep(delivery, "quoted"),
    };
    return { ...msg, parts: [toolPart] };
  });
  return didChange ? result : messages;
}

/** The delivery an authentic payload row carries; null for every other row. */
function readAgentMessageDelivery(msg: MuxMessage) {
  const peer = getAuthenticAgentPeerPayload(msg);
  if (peer != null) {
    // The task-tree relationship is usually "unrelated" even for the workspace that
    // launched us. Keep that routing detail on disk, not in the model's assignment.
    const meta = msg.metadata?.muxMetadata;
    if (meta?.type === "agent-peer-message" && meta.workspaceAssignment === true) {
      const { from, fromTitle, message } = peer.envelope;
      return { from, ...(fromTitle != null ? { fromTitle } : {}), assignment: message };
    }
    return peer.envelope;
  }
  // Family-message rows (old histories; the tools that wrote them are removed) have no envelope:
  // the sender comes from the header the server wrote before the sender's bytes. A row whose
  // header does not parse stays an assistant row.
  const [part] = msg.parts;
  const text =
    isFamilyMessagePayloadRow(msg) && msg.parts.length === 1 && part.type === "text"
      ? part.text
      : "";
  const sender = parseFamilyMessageSender(text);
  return sender == null
    ? null
    : { from: sender.senderWorkspaceId, relationship: sender.relationship, message: text };
}

/**
 * Same-turn counterpart for streamText's internal steps.
 *
 * The MuxMessage neutralizer above only sees the request built from persisted history. Tool
 * calls executed DURING a turn never reach it: the SDK feeds their inputs and results straight
 * into the next step, so repository text returned by bash/file_read in step N arrived at the
 * provider with the exact wrapper in step N+1 (the history path only caught it on the NEXT turn).
 *
 * Scope: tool-call `input`, tool-result `output`, and the reserved tags in assistant text and
 * unsigned reasoning. The model's own text from an earlier step of this turn reached step N+1
 * with the exact wrapper, so a reply that forged a peer envelope read like one at once. Assistant
 * content can carry no authentic agent-message envelope here (deliveries replay as tool
 * results). The assistant messages from `ownFrom` on are the turn's own step output, so every
 * reserved tag in them gets the model's label, as the history path labels that row on the next
 * turn: the request repeats the bytes the turn sent. Before `ownFrom`, the renames
 * (neutralizeAgentEnvelopeLookalikesInOwnText, and the plan-review rename as self) keep the self
 * and quoted labels the history path gave the built request (a damaged payload row's text is
 * quoted), so a second pass over it changes nothing and the prefix of every later step stays the
 * same. User text is left alone: at this seam the row metadata that proves a plan-feedback
 * envelope authentic is gone, and the history path has already neutralized every non-authentic
 * user row. Returns the same array when nothing changed.
 */
export function neutralizeAgentEnvelopeLookalikesInModelToolParts(
  messages: ModelMessage[],
  ownFrom = messages.length
): ModelMessage[] {
  let didChange = false;

  const result = messages.map((message, index): ModelMessage => {
    let changedMessage = false;
    const onChange = () => {
      didChange = true;
      changedMessage = true;
    };
    if (message.role === "tool") {
      const content: ToolModelMessage["content"] = message.content.map((part) =>
        neutralizeToolPart(part, onChange)
      );
      return changedMessage ? { ...message, content } : message;
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const relabel = index >= ownFrom ? relabelOwnText : relabelBuiltText;
      const content: Exclude<AssistantModelMessage["content"], string> = message.content.map(
        (part) => neutralizeAssistantPart(part, onChange, relabel)
      );
      return changedMessage ? { ...message, content } : message;
    }
    return message;
  });

  return didChange ? result : messages;
}

/** Assistant text of the built request: its self and quoted labels stay as the history gave them. */
const relabelBuiltText = (text: string) =>
  neutralizePlanReviewEnvelopeLookalikes(neutralizeAgentEnvelopeLookalikesInOwnText(text), "self");

/** The turn's own step output: every reserved tag gets the model's label. */
const relabelOwnText = (text: string) => neutralizeString(text, "self");

function neutralizeAssistantPart<P extends { type: string }>(
  part: P,
  onChange: () => void,
  relabel: (text: string) => string
): P {
  if (part.type !== "text" && part.type !== "reasoning") return neutralizeToolPart(part, onChange);
  const textPart = part as P & TextPart;
  // Signed reasoning keeps its bytes, as in the history pass.
  if (part.type === "reasoning" && textPart.providerOptions != null) return part;
  const text = relabel(textPart.text);
  if (text === textPart.text) return part;
  onChange();
  // A text part's provider options name the provider's stored item (OpenAI Responses' itemId),
  // and the SDK sends that item by reference, with the bytes it streamed, not these. Without
  // them the text goes inline, as the rebuild sends it from history, which keeps no item IDs.
  return { ...part, text, providerOptions: undefined };
}

function neutralizeToolPart<P extends { type: string }>(part: P, onChange: () => void): P {
  if (part.type === "tool-call") {
    const call = part as P & ToolCallPart;
    const input = neutralizeStringsDeep(call.input, toolFieldSource("input"));
    if (input === call.input) return part;
    onChange();
    return { ...part, input };
  }
  // A tool result's output, in every variant (text/json/error-text/error-json/content); media
  // `data` is base64 and never contains the wrapper, so those items keep their identity. Any other
  // part has no output and keeps its identity.
  const toolResult = part as P & Partial<ToolResultPart>;
  const output = neutralizeStringsDeep(toolResult.output, toolFieldSource("output"));
  if (output === toolResult.output) return part;
  onChange();
  return { ...part, output: output as ToolResultPart["output"] };
}

/** Unknown-first widening so tool-part payload fields can be read without cross-shape casts. */
function toRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/**
 * The model writes a tool call's input; its output and error text, like a delivered message,
 * quote text that neither the user nor the model wrote. Both passes use this, so a call keeps
 * its bytes from one step to the next.
 */
function toolFieldSource(field: "input" | "output" | "errorText"): AgentEnvelopeLookalikeSource {
  return field === "input" ? "self" : "quoted";
}

/** Both renames, each labelling its tags with the text's writer. */
function neutralizeString(value: string, source: AgentEnvelopeLookalikeSource): string {
  return neutralizePlanReviewEnvelopeLookalikes(
    neutralizeAgentEnvelopeLookalikes(value, source),
    source
  );
}

/**
 * Shape-preserving deep neutralization for JSON-serializable tool payloads. Returns the SAME
 * reference when nothing contains the lookalike tag so unchanged parts/messages keep identity
 * (binary leaves such as media byte arrays are never rebuilt because their entries never change).
 *
 * Iterative on purpose: tool results are arbitrary JSON from MCP/code-execution tools, and
 * JSON.parse accepts nesting far deeper than a recursive walk survives — a RangeError here
 * would fail the turn inside prepareStep. Post-order rebuild over an explicit stack, mirroring
 * the attachment extractor's walk; a repeated reference is walked once and a cycle is not
 * re-entered.
 */
function neutralizeStringsDeep(value: unknown, source: AgentEnvelopeLookalikeSource): unknown {
  if (typeof value === "string") return neutralizeString(value, source);
  if (typeof value !== "object" || value === null) return value;

  /** Rebuilt replacement per changed node; nodes without changes keep their identity. */
  const rebuilt = new Map<unknown, unknown>();
  /** Nodes already entered: a repeated reference is walked once and a cycle is not re-entered. */
  const seen = new Set<object>();
  const stack: Array<{ node: object; entered?: true }> = [{ node: value }];

  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    if (!frame.entered) {
      if (seen.has(frame.node)) continue;
      seen.add(frame.node);
      // Rebuilt after its children, which the stack holds above it.
      stack.push({ node: frame.node, entered: true });
      for (const child of Object.values(frame.node as Record<string, unknown>)) {
        if (typeof child === "object" && child !== null) stack.push({ node: child });
      }
      continue;
    }
    let changed = false;
    const rewrite = (child: unknown): unknown => {
      if (typeof child === "string") {
        const out = neutralizeString(child, source);
        if (out !== child) changed = true;
        return out;
      }
      if (rebuilt.has(child)) {
        changed = true;
        return rebuilt.get(child);
      }
      return child;
    };
    let next: unknown;
    if (Array.isArray(frame.node)) {
      next = frame.node.map(rewrite);
    } else {
      // Property KEYS are provider-bound text too: tool outputs are JSON.stringify'd into
      // tool_result content and tool-call inputs travel as request JSON, so a wrapper tag
      // hidden in a key would reach the model verbatim. Neutralize keys with the same rule as
      // values and keep every entry on a collision (first-seen keeps the plain name, later ones
      // get a stable " (n)" suffix) so nothing is dropped and output is a pure function of input.
      const entries: Array<[string, unknown]> = [];
      const taken = new Set<string>();
      for (const [key, child] of Object.entries(frame.node as Record<string, unknown>)) {
        let nextKey = neutralizeString(key, source);
        if (nextKey !== key) changed = true;
        for (let n = 2; taken.has(nextKey); n++) {
          nextKey = `${neutralizeString(key, source)} (${n})`;
          changed = true;
        }
        taken.add(nextKey);
        entries.push([nextKey, rewrite(child)]);
      }
      next = Object.fromEntries(entries);
    }
    if (changed) rebuilt.set(frame.node, next);
  }
  return rebuilt.has(value) ? rebuilt.get(value) : value;
}
