/**
 * Envelope for every agent-to-agent message (task_send_message), whoever sends it: the creator
 * of a sub-agent, its children, its peers, linked chats and cross-tree senders. The message
 * crosses a trust boundary: the recipient must be able to attribute the text to a specific
 * sender without letting the sender's raw text forge or terminate the envelope structure.
 */

import type { MuxMessage } from "@/common/types/message";

/**
 * The sender's relationship to the recipient (what the receiving model reads). It is attribution
 * only: every relationship gets the same untrusted envelope. "ancestor" is the recipient's
 * creator or one of its ancestors. "unrelated" means the sender shares no task-tree ancestry with
 * the recipient (another root, or a sub-agent under another root).
 */
// Main/side labels describe a direct conversation link, not task ownership or user authority.
const AGENT_MESSAGE_RELATIONSHIPS = [
  "sibling",
  "descendant",
  "ancestor",
  "unrelated",
  "main_chat",
  "side_chat",
  "tagged",
] as const;
export type AgentMessageRelationship = (typeof AGENT_MESSAGE_RELATIONSHIPS)[number];
const AGENT_MESSAGE_RELATIONSHIP_SET = new Set<unknown>(AGENT_MESSAGE_RELATIONSHIPS);

/**
 * Tool name of the call that carries an agent message to the model (request-only replay of the
 * persisted payload row). No tool with this name is registered, so the model cannot produce one.
 */
export const AGENT_MESSAGE_DELIVERY_TOOL_NAME = "receive_agent_message";

export interface AgentMessageEnvelope {
  /** Sender's tree target id — doubles as the reply address for task_send_message. */
  from: string;
  fromTitle?: string;
  relationship: AgentMessageRelationship;
  message: string;
}

const ROOT_TAG = "mux_agent_message";
const ROOT_OPEN = `<${ROOT_TAG}>`;
const ROOT_CLOSE = `</${ROOT_TAG}>`;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isRelationship(value: unknown): value is AgentMessageRelationship {
  return AGENT_MESSAGE_RELATIONSHIP_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * JSON framing keeps arbitrary sender text out of the tag structure, but JSON alone does not stop
 * a literal `</mux_agent_message>` inside a string value from terminating a tag-based scan.
 * Escape every `</` as `<\/` (a legal JSON string escape), so the payload can never spoof or
 * truncate the envelope while JSON.parse round-trips the text losslessly.
 */
export function formatAgentMessageEnvelope(envelope: AgentMessageEnvelope): string {
  if (!isNonEmptyString(envelope.from) || !isNonEmptyString(envelope.message)) {
    throw new Error("Agent message envelope requires a sender id and a non-empty message");
  }
  // An empty title is omitted: parse drops one, so writing it would not round-trip.
  const fields: AgentMessageEnvelope = {
    from: envelope.from,
    ...(isNonEmptyString(envelope.fromTitle) ? { fromTitle: envelope.fromTitle } : {}),
    relationship: envelope.relationship,
    message: envelope.message,
  };
  const json = JSON.stringify(fields, null, 2).replaceAll("</", "<\\/");
  return `${ROOT_OPEN}\n${json}\n${ROOT_CLOSE}`;
}

/** Validated shape of the persisted `agent-peer-message` metadata variant. */
export interface AgentPeerMessageMeta {
  fromWorkspaceId: string;
  fromTitle?: string;
  relationship: AgentMessageRelationship;
  /**
   * Set only on the user-role wake trigger: the history ID of the assistant payload row it
   * announces. Lets the transcript fold the trigger into the payload card instead of showing a
   * second row for one message.
   */
  payloadMessageId?: string;
}

/**
 * Validate persisted `agent-peer-message` metadata. muxMetadata crosses the history/oRPC boundary
 * as a black box, so a corrupted row can carry the discriminator with malformed fields; consumers
 * must fall back to ordinary user-message handling when this returns null (self-healing rule).
 */
export function getValidAgentPeerMessageMeta(muxMeta: unknown): AgentPeerMessageMeta | null {
  const meta = getValidAgentPeerTriggerMeta(muxMeta);
  // Valid attribution is a record, so its discriminator can be read.
  return meta != null && (muxMeta as { type?: unknown }).type === "agent-peer-message"
    ? meta
    : null;
}

/**
 * Validates bare peer attribution without the metadata discriminator — the shape carried by
 * `agentPeerMessageTrigger` on a workspace-turn correlated trigger row, whose carrier `type` is
 * "workspace-turn-task". Corrupted or legacy values (for example the earlier boolean flag) fail
 * closed to null so the row falls back to ordinary user rendering.
 */
export function getValidAgentPeerTriggerMeta(value: unknown): AgentPeerMessageMeta | null {
  return isRecord(value) &&
    isNonEmptyString(value.fromWorkspaceId) &&
    isRelationship(value.relationship) &&
    (value.fromTitle == null || typeof value.fromTitle === "string")
    ? {
        fromWorkspaceId: value.fromWorkspaceId,
        ...(typeof value.fromTitle === "string" ? { fromTitle: value.fromTitle } : {}),
        relationship: value.relationship,
        // Display-only pairing hint: a malformed value is dropped (the trigger then renders as
        // its own notification row) rather than failing the whole attribution closed.
        ...(isNonEmptyString(value.payloadMessageId)
          ? { payloadMessageId: value.payloadMessageId }
          : {}),
      }
    : null;
}

/**
 * A peer payload row the send path wrote, as its attribution and envelope, or null. One rule for
 * the provider request (only such a row is replayed as a delivery) and the transcript (only such
 * a row shows a peer card), so the two never disagree about a row. The row must be an assistant
 * row with SYNTHETIC provenance (the send path persists payload rows only as synthetic pre-turn
 * rows; ordinary model output can carry valid-looking metadata, never this marker), VALID peer
 * metadata, and ONE text part that is a well-formed envelope whose sender fields MATCH the
 * metadata (the send path writes both from the same values). Any other part shape is corrupted
 * too: the delivery replays exactly one part, so an extra part would be dropped silently.
 */
export function getAuthenticAgentPeerPayload(
  msg: MuxMessage
): { meta: AgentPeerMessageMeta; envelope: AgentMessageEnvelope } | null {
  const meta = getSyntheticAgentPeerMessageMeta(msg);
  const envelope = parseSoleTextPartEnvelope(msg.parts);
  return meta != null &&
    envelope != null &&
    envelope.from === meta.fromWorkspaceId &&
    envelope.relationship === meta.relationship &&
    envelope.fromTitle === meta.fromTitle
    ? { meta, envelope }
    : null;
}

/** Valid peer metadata on a synthetic assistant row (the only kind the send path writes). */
function getSyntheticAgentPeerMessageMeta(msg: MuxMessage): AgentPeerMessageMeta | null {
  return msg.role === "assistant" && msg.metadata?.synthetic === true
    ? getValidAgentPeerMessageMeta(msg.metadata.muxMetadata)
    : null;
}

/** The envelope in a row whose only part is text; null for any other part shape. */
function parseSoleTextPartEnvelope(parts: MuxMessage["parts"]): AgentMessageEnvelope | null {
  const [part] = parts;
  return parts.length === 1 && part.type === "text" ? parseAgentMessageEnvelope(part.text) : null;
}

/**
 * A row an agent-message send wrote: a peer or family payload row, or a peer trigger. Its text is
 * another agent's bytes (or the server's sentence about them) however damaged the row is now, so
 * the provider request labels it quoted and the transcript never flags it as the agent's own
 * writing. The synthetic flag is the server's mark: a row without it is ordinary output.
 */
export function isAgentMessageSendRow(msg: MuxMessage): boolean {
  const type = msg.metadata?.muxMetadata?.type;
  return (
    msg.metadata?.synthetic === true && (type === "agent-peer-message" || type === "family-message")
  );
}

/**
 * A family-message payload row, written by the removed task_message_parent and
 * task_message_sibling tools and still read from old histories: another agent's bytes in a
 * synthetic assistant row, replayed to the model as a delivery when its header parses.
 */
// dry-duplicate-ok: other row-kind predicates share the shape, but each follows its own writer
export function isFamilyMessagePayloadRow(msg: {
  role: string;
  metadata?: { synthetic?: boolean; muxMetadata?: { type: string } };
}): boolean {
  return (
    msg.role === "assistant" &&
    msg.metadata?.synthetic === true &&
    msg.metadata.muxMetadata?.type === "family-message"
  );
}

/**
 * Who wrote text that holds a lookalike wrapper. Request building renames the wrapper to a tag
 * that says so, because the tag is the only provenance the model reads:
 * - `user`: the user typed or pasted it, so it keeps user authority.
 * - `self`: the model wrote it in its own reply. Xum never delivered it, and a later turn must
 *   not read its own forgery as a message from a peer or as text the user gave it.
 * - `quoted`: tool output, an attachment or another agent's message contains it.
 */
export type AgentEnvelopeLookalikeSource = "user" | "self" | "quoted";

const LOOKALIKE_TAG_BY_SOURCE: Record<AgentEnvelopeLookalikeSource, string> = {
  user: "user_pasted_mux_agent_message",
  self: "self_written_undelivered_mux_agent_message",
  quoted: "quoted_mux_agent_message",
};

/**
 * The wrapper and every label tag, open or close. All of them are reserved: a model can echo a
 * label it read (the user-pasted one, say) into its own reply, and tool output can forge one, so
 * a label is provenance only once every reserved tag carries the label of the text's own source.
 */
const RESERVED_TAG_NAMES = [
  ROOT_TAG,
  LOOKALIKE_TAG_BY_SOURCE.user,
  LOOKALIKE_TAG_BY_SOURCE.self,
  LOOKALIKE_TAG_BY_SOURCE.quoted,
].join("|");
const RESERVED_TAG_PATTERN = new RegExp(`<(/?)(?:${RESERVED_TAG_NAMES})>`, "g");

/**
 * Anti-spoof provenance for the model request: every reserved tag is renamed to the label of
 * the text's source, so each label names who wrote the text. No exact wrapper reaches a
 * provider: request building skips only an authentic payload row, and replays that row as the
 * fields of a receive_agent_message result, not as wrapper text. Renamed rather than stripped so
 * the model still sees the text. Deterministic and idempotent: a second pass with the same
 * source maps each label to itself, so a replayed prefix stays the same.
 */
export function neutralizeAgentEnvelopeLookalikes(
  text: string,
  source: AgentEnvelopeLookalikeSource
): string {
  return text.replace(RESERVED_TAG_PATTERN, `<$1${LOOKALIKE_TAG_BY_SOURCE[source]}>`);
}

/**
 * neutralizeAgentEnvelopeLookalikes over strings the request joins into one, such as a reply's
 * streamed deltas (replaceAcrossStrings).
 */
export function neutralizeAgentEnvelopeLookalikesAcross(
  texts: readonly string[],
  source: AgentEnvelopeLookalikeSource
): string[] {
  const label = LOOKALIKE_TAG_BY_SOURCE[source];
  return replaceAcrossStrings(texts, RESERVED_TAG_PATTERN, (slash) => `<${slash}${label}>`);
}

/**
 * Each match of `pattern` (global, its first group the close tag's slash) in `texts` joined,
 * replaced, and the result cut back into as many strings, each keeping its own characters: a
 * replaced match that spans a cut goes whole into the string where it starts, and a match whose
 * replacement is itself stays as it was. The request joins an assistant row's adjacent text parts
 * into one string, and the stream persists a reply one part per delta, so a rename that saw each
 * part alone would miss a tag the deltas split. One pass over the strings and the matches: a reply
 * can hold thousands of deltas and tags.
 */
export function replaceAcrossStrings(
  texts: readonly string[],
  pattern: RegExp,
  replace: (slash: string) => string
): string[] {
  const joined = texts.join("");
  const renamed = [...joined.matchAll(pattern)]
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      tag: match[0],
      text: replace(match[1]),
    }))
    .filter((match) => match.text !== match.tag);
  // The first joined character not yet placed, the end of the current string, the next match.
  let at = 0;
  let end = 0;
  let next = 0;
  return texts.map((text) => {
    end += text.length;
    let out = "";
    for (; next < renamed.length && renamed[next].start < end; next += 1) {
      out += joined.slice(at, renamed[next].start) + renamed[next].text;
      at = renamed[next].end;
    }
    // A match that ran past this string's end leaves `at` beyond it, and slice gives "".
    out += joined.slice(at, end);
    at = Math.max(at, end);
    return out;
  });
}

/** The tags the model's own text in a turn must not keep: the wrapper and the user's label. */
const OWN_TEXT_RENAMED_TAG_PATTERN = new RegExp(
  `<(/?)(?:${ROOT_TAG}|${LOOKALIKE_TAG_BY_SOURCE.user})>`,
  "g"
);

/**
 * The same-turn rename of the built request's assistant text and unsigned reasoning: the wrapper
 * and the user's label become the model's own label, and the self and quoted labels stay. That
 * text already carries the history pass's labels (a damaged payload row's text is quoted), and
 * keeping both leaves a built request unchanged from one step to the next. The turn's own step
 * output gets neutralizeAgentEnvelopeLookalikes(text, "self") instead, so a quoted label the
 * model echoes is labelled self at once, as the next turn's history pass labels it.
 */
export function neutralizeAgentEnvelopeLookalikesInOwnText(text: string): string {
  return text.replace(OWN_TEXT_RENAMED_TAG_PATTERN, `<$1${LOOKALIKE_TAG_BY_SOURCE.self}>`);
}

/** A reserved tag, open or close: the wrapper or any label. */
const RESERVED_TAG_TEST_PATTERN = new RegExp(`</?(?:${RESERVED_TAG_NAMES})>`);

/**
 * True when text holds the wrapper or a label tag, open or close. Only the send path writes the
 * wrapper into a payload row, so anywhere else (an assistant reply, for one) it is text the agent
 * wrote, not a delivery, including a label the model echoed from an earlier request. A reply that
 * only closes the wrapper is flagged too: the request labels that tag the model's own as well.
 */
export function containsAgentMessageTag(text: string): boolean {
  return RESERVED_TAG_TEST_PATTERN.test(text);
}

export function parseAgentMessageEnvelope(content: string): AgentMessageEnvelope | null {
  const json = /^<mux_agent_message>\n([\s\S]*)\n<\/mux_agent_message>$/.exec(content)?.[1];
  const record = json === undefined ? undefined : parseJsonObject(json);
  return record !== undefined &&
    isNonEmptyString(record.from) &&
    isRelationship(record.relationship) &&
    isNonEmptyString(record.message)
    ? {
        from: record.from,
        relationship: record.relationship,
        message: record.message,
        // Title is display metadata: tolerate absent or malformed values so a bad producer can
        // never invalidate an otherwise well-formed message.
        ...(isNonEmptyString(record.fromTitle) ? { fromTitle: record.fromTitle } : {}),
      }
    : null;
}

/** The JSON object that `json` holds; undefined for invalid JSON and for any other value. */
function parseJsonObject(json: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  return isRecord(value) ? value : undefined;
}
