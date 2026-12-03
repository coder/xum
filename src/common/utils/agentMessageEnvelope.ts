/**
 * Envelope for agent peer messages (sibling/cousin, descendant→ancestor, and cross-tree sends via
 * task_send_message). Unlike parent→descendant guidance, these messages cross a trust boundary:
 * the recipient must be able to attribute the text to a specific sender without letting the
 * sender's raw text forge or terminate the envelope structure.
 */

/**
 * The sender's relationship to the recipient (what the receiving model reads). "unrelated" means
 * the sender shares no task-tree ancestry with the recipient (another root, or a sub-agent under
 * another root); it describes ancestry only and grants no authority beyond a sibling's.
 */
// Main/side labels describe a direct conversation link, not task ownership or user authority.
const AGENT_MESSAGE_RELATIONSHIPS = [
  "sibling",
  "descendant",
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
  const json = JSON.stringify(envelope, null, 2).replaceAll("</", "<\\/");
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
  if (typeof muxMeta !== "object" || muxMeta === null) return null;
  const record = muxMeta as Record<string, unknown>;
  if (record.type !== "agent-peer-message") return null;
  return getValidAgentPeerTriggerMeta(muxMeta);
}

/**
 * Validates bare peer attribution without the metadata discriminator — the shape carried by
 * `agentPeerMessageTrigger` on a workspace-turn correlated trigger row, whose carrier `type` is
 * "workspace-turn-task". Corrupted or legacy values (for example the earlier boolean flag) fail
 * closed to null so the row falls back to ordinary user rendering.
 */
export function getValidAgentPeerTriggerMeta(value: unknown): AgentPeerMessageMeta | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!isNonEmptyString(record.fromWorkspaceId)) return null;
  if (!isRelationship(record.relationship)) return null;
  if (record.fromTitle != null && typeof record.fromTitle !== "string") return null;
  return {
    fromWorkspaceId: record.fromWorkspaceId,
    ...(typeof record.fromTitle === "string" ? { fromTitle: record.fromTitle } : {}),
    relationship: record.relationship,
    // Display-only pairing hint: a malformed value is dropped (the trigger then renders as its
    // own notification row) rather than failing the whole attribution closed.
    ...(isNonEmptyString(record.payloadMessageId)
      ? { payloadMessageId: record.payloadMessageId }
      : {}),
  };
}

/**
 * A family-message payload row (task_message_parent, task_message_sibling): another agent's
 * bytes that the server writes as a synthetic assistant row. The model can write neither marker,
 * so the provider request labels its text quoted and the transcript does not flag it as the
 * agent's own writing.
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
const RESERVED_TAG_PATTERN = new RegExp(
  `<(/?)(?:${[ROOT_TAG, ...Object.values(LOOKALIKE_TAG_BY_SOURCE)].join("|")})>`,
  "g"
);

/**
 * Anti-spoof provenance for the model request: every wrapper that did not come from the
 * peer-message send path, and every label tag, is renamed to the label of its source, so the
 * exact wrapper a provider sees is server provenance and each label names who wrote the text.
 * Renamed rather than stripped so the model still sees the text. Deterministic and idempotent:
 * a second pass with the same source maps each label to itself, so a replayed prefix stays the
 * same.
 */
export function neutralizeAgentEnvelopeLookalikes(
  text: string,
  source: AgentEnvelopeLookalikeSource
): string {
  // Every reserved tag ends with the wrapper's name.
  if (!text.includes(ROOT_TAG)) return text;
  return text.replace(RESERVED_TAG_PATTERN, `<$1${LOOKALIKE_TAG_BY_SOURCE[source]}>`);
}

/** An opening reserved tag: the wrapper or any label, as RESERVED_TAG_PATTERN lists them. */
const RESERVED_OPEN_TAG_PATTERN = new RegExp(
  `<(?:${[ROOT_TAG, ...Object.values(LOOKALIKE_TAG_BY_SOURCE)].join("|")})>`
);

/**
 * True when text holds the wrapper or a label tag. Only the send path writes the wrapper into a
 * payload row, so anywhere else (an assistant reply, for one) it is text the agent wrote, not a
 * delivery, including a label the model echoed from an earlier request.
 */
export function containsAgentMessageTag(text: string): boolean {
  return RESERVED_OPEN_TAG_PATTERN.test(text);
}

export function parseAgentMessageEnvelope(content: string): AgentMessageEnvelope | null {
  const root = /^<mux_agent_message>\n([\s\S]*)\n<\/mux_agent_message>$/.exec(content);
  if (!root) return null;

  let value: unknown;
  try {
    value = JSON.parse(root[1]);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  if (
    !isNonEmptyString(record.from) ||
    !isRelationship(record.relationship) ||
    !isNonEmptyString(record.message)
  ) {
    return null;
  }

  return {
    from: record.from,
    relationship: record.relationship,
    message: record.message,
    // Title is display metadata: tolerate absent or malformed values so a bad producer can
    // never invalidate an otherwise well-formed message.
    ...(isNonEmptyString(record.fromTitle) ? { fromTitle: record.fromTitle } : {}),
  };
}
