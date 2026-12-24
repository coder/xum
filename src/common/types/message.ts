import type { StreamStopCause } from "@/common/types/streamStopCause";
import type { ModelMessage, UIMessage } from "ai";
import type { LanguageModelV2Usage } from "@ai-sdk/provider";
import type { StreamErrorType } from "./errors";
import type { ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { FilePart, MuxToolPartSchema } from "@/common/orpc/schemas";
import type { CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE } from "@/common/constants/coderOAuth";
import type {
  ContextBoundaryKind,
  PersistedContextBoundaryKind,
} from "@/common/constants/contextBoundary";
import type { GoalSyntheticMessageKind, TaskTurnKind } from "@/constants/goals";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { z } from "zod";
import type { AgentMode } from "./mode";
import type { AgentSkillScope } from "./agentSkill";
import type {
  AgentMessageRelationship,
  AgentPeerMessageMeta,
} from "@/common/utils/agentMessageEnvelope";
import type { ThinkingLevel } from "./thinking";
import type { AutoModelRoutingRecord } from "./autoModelRouting";
import { type ReviewNoteData, formatReviewForModel } from "./review";
import { isMcpPromptCommandKey } from "@/common/utils/tools/mcpPromptCommandKey";
import type { PlanReviewRecordKind } from "@/common/utils/planReview/planReviewRecord";
import { isPlanReviewRecordMessage } from "@/common/utils/planReview/planReviewEnvelope";

export type { ModelMessage };

/**
 * Review data stored in message metadata for display.
 * Alias for ReviewNoteData - they have identical shape.
 */
export type ReviewNoteDataForDisplay = ReviewNoteData;

/**
 * Content that a user wants to send in a message.
 * Shared between normal send and continue-after-compaction to ensure
 * both paths handle the same fields (text, attachments, reviews).
 */
export interface UserMessageContent {
  text: string;
  fileParts?: FilePart[];
  /** Review data - formatted into message text AND stored in metadata for display */
  reviews?: ReviewNoteDataForDisplay[];
}

/**
 * Input for follow-up content - what call sites provide when triggering compaction.
 * Does not include model/agentId since those come from sendMessageOptions.
 */
export interface CompactionFollowUpInput extends UserMessageContent {
  /** Message metadata to apply to the queued follow-up user message (e.g., preserve /skill display) */
  muxMetadata?: MuxMessageMetadata;
  /**
   * Explicit model override reconstructed from the original send (a composed
   * "/model /skill" one-shot). Without it, a compact-and-retry rebuild would
   * re-dispatch the skill through class routing even though the user
   * explicitly overrode the model for that invocation.
   */
  model?: string;
  /** Rides with `model`: an explicit one-shot must keep bypassing class routing on re-dispatch. */
  skipSkillModelRouting?: boolean;
  /**
   * Explicit one-shot thinking reconstructed from the original send
   * ("/haiku+0 /skill", "/+high /skill"). Resolved against `model` when
   * present, else against the workspace model at rebuild time.
   */
  thinkingLevel?: ThinkingLevel;
  /**
   * Raw numeric one-shot thinking index ("/+2 /skill"). Model-relative: the
   * re-dispatched send re-resolves it against the routed class model when
   * skill routing applies (see SendMessageOptions.oneShotThinkingIndex).
   */
  oneShotThinkingIndex?: number;
  /**
   * The original send chose its thinking level itself ("/+high /skill"), so composer Auto must not
   * replace it. `thinkingLevel` alone cannot say so: a follow-up without a one-shot carries the
   * composer's own level there. `skipSkillModelRouting` says the same of the model.
   */
  explicitThinkingLevel?: boolean;
  /** One-shot overrides carried through compaction must not persist as new workspace defaults. */
  skipAiSettingsPersistence?: boolean;
}

/**
 * SendMessageOptions fields that should be preserved across compaction.
 * These affect how the follow-up message is processed (thinking level, system instructions, etc.)
 * and should use the user's original settings, not compaction defaults.
 */
type PreservedSendOptions = Pick<
  SendMessageOptions,
  | "thinkingLevel"
  | "reasoningMode"
  | "serviceTier"
  | "additionalSystemInstructions"
  | "providerOptions"
  | "disableWorkspaceAgents"
  | "toolPolicy"
  | "strictAgentResolution"
  | "skipAiSettingsPersistence"
  | "skipSkillModelRouting"
  | "oneShotThinkingIndex"
>;

/**
 * Extract the send options that should be preserved across compaction.
 * Use this helper to avoid duplicating the field list when building CompactionFollowUpRequest.
 */
export function pickPreservedSendOptions(options: SendMessageOptions): PreservedSendOptions {
  // Unset fields are OMITTED, not emitted as explicit undefined: compaction recovery spreads
  // this pick over an already-persisted follow-up, and an undefined key would clobber the
  // original preserved value (e.g. a restricted turn's toolPolicy) instead of leaving it.
  return {
    ...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
    ...(options.reasoningMode !== undefined ? { reasoningMode: options.reasoningMode } : {}),
    ...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}),
    ...(options.additionalSystemInstructions !== undefined
      ? { additionalSystemInstructions: options.additionalSystemInstructions }
      : {}),
    ...(options.providerOptions !== undefined ? { providerOptions: options.providerOptions } : {}),
    ...(options.disableWorkspaceAgents !== undefined
      ? { disableWorkspaceAgents: options.disableWorkspaceAgents }
      : {}),
    // Security: a restricted turn (including a terminal-wake send restoring the caller's
    // policy) that triggers on-send compaction must not redispatch its follow-up allow-all.
    ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
    // Delegated turns with explicit agent overrides must stay loud across the
    // compaction replay too — dropping this would let the follow-up silently
    // fall back to exec if the agent vanished in the meantime.
    ...(options.strictAgentResolution !== undefined
      ? { strictAgentResolution: options.strictAgentResolution }
      : {}),
    ...(options.skipAiSettingsPersistence !== undefined
      ? { skipAiSettingsPersistence: options.skipAiSettingsPersistence }
      : {}),
    // A one-shot's routing bypass and raw thinking index must survive into a
    // compaction follow-up, or the re-dispatch re-routes/re-ladders the send.
    // Same omit-if-unset rule as above: an explicit undefined would clobber
    // the original preserved value when spread over a persisted follow-up.
    ...(options.skipSkillModelRouting !== undefined
      ? { skipSkillModelRouting: options.skipSkillModelRouting }
      : {}),
    ...(options.oneShotThinkingIndex !== undefined
      ? { oneShotThinkingIndex: options.oneShotThinkingIndex }
      : {}),
  };
}

export type StartupRetrySendOptions = Pick<
  SendMessageOptions,
  | "model"
  | "agentId"
  | "thinkingLevel"
  | "reasoningMode"
  | "serviceTier"
  | "toolPolicy"
  | "additionalSystemInstructions"
  | "maxOutputTokens"
  | "providerOptions"
  | "disableWorkspaceAgents"
  | "strictAgentResolution"
  /**
   * Marks a turn that ran on a selection it did not save (a one-shot send): a background job it
   * started wakes on that selection (findOneShotJobTurnSelection). Startup retry ignores it.
   */
  | "skipAiSettingsPersistence"
> & {
  /**
   * Correlation metadata that must survive restart recovery: delegated
   * workspace turns and interrupted compaction requests. A resumed compaction
   * stream needs its original metadata so trailing synthetic rows cannot break
   * compaction detection (resolveCompactionRequest only skips synthetic rows
   * when the stream itself identifies as a compaction request).
   */
  muxMetadata?:
    | Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>
    | Extract<MuxMessageMetadata, { type: "compaction-request" }>;
  /** Internal-only Copilot billing override for startup auto-retry. */
  agentInitiated?: boolean;
  /** Internal goal continuation classification for startup auto-retry accounting. */
  goalKind?: GoalSyntheticMessageKind;
  /**
   * Goal identity matching `goalKind`. Not persisted by
   * pickStartupRetrySendOptions (the user row's own metadata.goalId is the
   * durable copy); startup recovery re-derives it so resumed streams keep
   * goal-scoped compaction follow-ups (Codex P2 PRRT_kwDOPxxmWM6cIv2E).
   */
  goalId?: string;
  /**
   * Pre-skill-routing compaction context for routed turns (durable subset),
   * restored on startup retry so the routed compaction policy survives a
   * relaunch. One level deep by construction — the nested pick never
   * receives a compactionBaseOptions of its own.
   */
  compactionBaseOptions?: Omit<StartupRetrySendOptions, "compactionBaseOptions">;
  /**
   * True when the routed turn carried project-scope skill content at
   * acceptance: every resumed dispatch (same-session auto-retry, startup
   * recovery) must re-verify Project Trust before replaying the persisted
   * routed options — the resume path bypasses the send gates.
   */
  routedProjectConsent?: boolean;
  /** Automatic sub-agent turn provenance (see TaskTurnKind); resumed turns keep it. */
  taskTurnKind?: TaskTurnKind;
};

/**
 * The SendMessageOptions keys pickStartupRetrySendOptions persists (its
 * muxMetadata narrowing and retry-state extras aside). Restore paths that
 * re-admit persisted JSON parse AGAINST this whitelist — the general send
 * schema is broader, and a corrupted row smuggling a non-durable field like
 * editMessageId into a restored send would flip behavioral switches (the
 * edit/truncation path) instead of replaying configuration. The record's type
 * makes a new durable option an error here until it is listed.
 */
const STARTUP_RETRY_DURABLE_SEND_OPTIONS: Record<
  Extract<keyof StartupRetrySendOptions, keyof SendMessageOptions>,
  true
> = {
  model: true,
  agentId: true,
  thinkingLevel: true,
  reasoningMode: true,
  serviceTier: true,
  toolPolicy: true,
  additionalSystemInstructions: true,
  maxOutputTokens: true,
  providerOptions: true,
  disableWorkspaceAgents: true,
  strictAgentResolution: true,
  skipAiSettingsPersistence: true,
  muxMetadata: true,
};
export const STARTUP_RETRY_DURABLE_SEND_OPTION_KEYS = Object.keys(
  STARTUP_RETRY_DURABLE_SEND_OPTIONS
) as Array<keyof typeof STARTUP_RETRY_DURABLE_SEND_OPTIONS>;

/**
 * Snapshot retry-relevant send options so startup recovery can resume interrupted
 * turns with the same request configuration (model/provider options/system hints).
 */
export function pickStartupRetrySendOptions(
  options: SendMessageOptions,
  agentInitiated?: boolean,
  goalKind?: GoalSyntheticMessageKind,
  taskTurnKind?: TaskTurnKind,
  compactionBaseOptions?: SendMessageOptions,
  routedProjectConsent?: boolean
): StartupRetrySendOptions {
  const typedMuxMetadata = options.muxMetadata as MuxMessageMetadata | undefined;
  const workspaceTurnMuxMetadata =
    typedMuxMetadata?.type === "workspace-turn-task" ? typedMuxMetadata : undefined;
  return {
    model: options.model,
    agentId: options.agentId,
    thinkingLevel: options.thinkingLevel,
    reasoningMode: options.reasoningMode,
    serviceTier: options.serviceTier,
    toolPolicy: options.toolPolicy,
    additionalSystemInstructions: options.additionalSystemInstructions,
    maxOutputTokens: options.maxOutputTokens,
    providerOptions: options.providerOptions,
    disableWorkspaceAgents: options.disableWorkspaceAgents,
    // Keep explicit-agent turns loud across restart recovery (see pickPreservedSendOptions).
    strictAgentResolution: options.strictAgentResolution,
    ...(options.skipAiSettingsPersistence === true ? { skipAiSettingsPersistence: true } : {}),
    ...(workspaceTurnMuxMetadata != null ? { muxMetadata: workspaceTurnMuxMetadata } : {}),
    ...(agentInitiated === true ? { agentInitiated: true } : {}),
    ...(goalKind != null ? { goalKind } : {}),
    // Routed turns persist their pre-routing compaction context (durable
    // fields only) so a post-relaunch retry keeps the routed compaction
    // policy instead of force-compacting at the workspace threshold against
    // the routed window. Absent on non-routed turns and rows written by
    // older versions — both fall back to today's behavior.
    ...(compactionBaseOptions != null
      ? {
          compactionBaseOptions: pickStartupRetrySendOptions(compactionBaseOptions),
        }
      : {}),
    ...(routedProjectConsent === true ? { routedProjectConsent: true } : {}),
    ...(taskTurnKind != null ? { taskTurnKind } : {}),
  };
}

export interface CompactionFollowUpDispatchOptions {
  /** Source marker for internal resume follow-ups, not user-authored prompts. */
  source?: "internal-resume";
  /** Skip the queued follow-up instead of replaying it later if the workspace stopped being idle. */
  requireIdle?: boolean;
}

/**
 * Content to send after compaction completes.
 * Extends CompactionFollowUpInput with model/agentId for the follow-up message,
 * plus preserved send options so the follow-up uses the same settings as the
 * original user message.
 *
 * These fields are required because compaction uses its own agentId ("compact")
 * and potentially a different model for summarization. The follow-up message
 * should use the user's original model, agentId, and send options.
 *
 * Call sites provide CompactionFollowUpInput; prepareCompactionMessage converts
 * it to CompactionFollowUpRequest by adding model/agentId/options from sendMessageOptions.
 */
export interface CompactionFollowUpRequest extends CompactionFollowUpInput, PreservedSendOptions {
  /** Model to use for the follow-up message (user's original model, not compaction model) */
  model: string;
  /** Agent ID for the follow-up message (user's original agentId, not "compact") */
  agentId: string;
  /** Preserve internal sub-agent/automation attribution across the mechanical compact turn. */
  agentInitiated?: boolean;
  /** Internal goal continuation classification for synthetic follow-up accounting. */
  goalKind?: GoalSyntheticMessageKind;
  /**
   * Goal identity matching `goalKind`. Preserved through compaction so the
   * re-dispatched follow-up row stays goal-scoped for chat-tail
   * reconciliation instead of degrading to a legacy unscoped row (Codex P2
   * PRRT_kwDOPxxmWM6cIv2E).
   */
  goalId?: string;
  /**
   * Automatic sub-agent turn provenance (see TaskTurnKind). Preserved through compaction so
   * the re-dispatched follow-up is still classified (and set_goal-gated) as that task turn.
   */
  taskTurnKind?: TaskTurnKind;
  /**
   * The send this follow-up came from launched its turn (MuxMessageMetadata.launchesTurn), so the
   * redispatched follow-up does too. Written only by the backend from that send's own flag.
   */
  launchesTurn?: boolean;
  /** Internal dispatch guardrails for crash-safe follow-up recovery. */
  dispatchOptions?: CompactionFollowUpDispatchOptions;
  /**
   * Open delegated workspace-turn correlation captured before on-send
   * compaction consumed this follow-up (e.g. a bash-monitor wake continuing a
   * turn cut at a tool boundary). Compaction hides the correlated assistant
   * behind the new boundary, so the continuation stream re-inherits the
   * correlation from this stamp on the persisted summary instead (see
   * AgentSession.inheritOpenWorkspaceTurnMetadata).
   */
  workspaceTurnMetadata?: Extract<MuxMessageMetadata, { type: "workspace-turn-task" }>;
  /**
   * The interrupted stream ran with a routed consent gate (skill class routing
   * or an inherited obligation). Its continuation streams on the same routed
   * options and can still carry repository-controlled content — preserved tail
   * copies of the project snapshot, post-compaction project-skill attachments —
   * so the dispatch re-verifies Project Trust like a resumed routed turn.
   * Persisted with the follow-up: a restart between the boundary commit and
   * the dispatch must not drop the obligation.
   */
  routedProjectConsent?: boolean;
  /**
   * Auto routing decision made for the diverted send. The redispatched turn
   * persists it instead of classifying (and billing) again.
   */
  autoModelRouting?: AutoModelRoutingRecord;
  /**
   * The diverted send already ran the message.send prompt hooks: the redispatch must not run them
   * a second time. Only Xum sets it (stripClientPluginSendHookFields drops a client's).
   */
  pluginSendHooksApplied?: true;
  /** The diverted send's prompt-hook context, restored on the redispatched user row. */
  pluginHookContext?: PluginHookContextEntry[];
}

/**
 * True when the content is the default resume sentinel ("Continue")
 * with no attachments.
 */
export function isDefaultSourceContent(content?: Partial<UserMessageContent>): boolean {
  if (!content) return false;
  const text = typeof content.text === "string" ? content.text.trim() : "";
  const hasFiles = (content.fileParts?.length ?? 0) > 0;
  const hasReviews = (content.reviews?.length ?? 0) > 0;
  return text === "Continue" && !hasFiles && !hasReviews;
}

// Parsed compaction request data (shared type for consistency)
export interface CompactionRequestData {
  model?: string; // Custom model override for compaction
  maxOutputTokens?: number;
  /** Content to send after compaction completes. Backend binds model/agentId at send time. */
  followUpContent?: CompactionFollowUpRequest;
}

/**
 * Process UserMessageContent into final message text and metadata.
 * Used by both normal send path and backend continue message processing.
 *
 * @param content - The user message content (text, attachments, reviews)
 * @param existingMetadata - Optional existing metadata to merge with (e.g., for compaction messages)
 * @returns Object with finalText (reviews prepended) and metadata (reviews for display)
 */
export function prepareUserMessageForSend(
  content: UserMessageContent,
  existingMetadata?: MuxMessageMetadata
): {
  finalText: string;
  metadata: MuxMessageMetadata | undefined;
} {
  const { text, reviews } = content;

  // Format reviews into message text
  const reviewsText = reviews?.length ? reviews.map(formatReviewForModel).join("\n\n") : "";
  const finalText = reviewsText ? reviewsText + (text ? "\n\n" + text : "") : text;

  // Build metadata with reviews for display
  let metadata: MuxMessageMetadata | undefined = existingMetadata;
  if (reviews?.length) {
    metadata = metadata ? { ...metadata, reviews } : { type: "normal", reviews };
  }

  return { finalText, metadata };
}

export interface InlineSkillSnapshotForDisplay {
  skillName: string;
  scope: AgentSkillScope;
  snapshot: { frontmatterYaml?: string; body?: string };
}

export type InlineSkillSnapshotMap = Record<string, InlineSkillSnapshotForDisplay>;

export interface AgentSkillReference {
  skillName: string;
  scope: AgentSkillScope;
  source: "slash" | "inline";
}

export function dedupeAgentSkillRefs(refs: AgentSkillReference[]): AgentSkillReference[] {
  const dedupedRefs: AgentSkillReference[] = [];
  const indexBySkillName = new Map<string, number>();

  for (const ref of refs) {
    const existingIndex = indexBySkillName.get(ref.skillName);
    if (existingIndex === undefined) {
      indexBySkillName.set(ref.skillName, dedupedRefs.length);
      dedupedRefs.push(ref);
      continue;
    }

    const existingRef = dedupedRefs[existingIndex];
    if (!existingRef) {
      throw new Error(`Missing agent skill ref for index ${existingIndex}`);
    }

    if (existingRef.source === "inline" && ref.source === "slash") {
      dedupedRefs[existingIndex] = ref;
    }
  }

  return dedupedRefs;
}

export function mergeAgentSkillRefs(
  existing: AgentSkillReference[] | undefined,
  additions: AgentSkillReference[]
): AgentSkillReference[] {
  return dedupeAgentSkillRefs([...(existing ?? []), ...additions]);
}

function getExistingAgentSkillRefs(
  metadata: MuxMessageMetadata | undefined
): AgentSkillReference[] | undefined {
  const refs = metadata?.agentSkillRefs;
  return Array.isArray(refs) ? refs : undefined;
}

export function withAgentSkillRefs(
  metadata: MuxMessageMetadata | undefined,
  refs: AgentSkillReference[]
): MuxMessageMetadata | undefined {
  const existingRefs = getExistingAgentSkillRefs(metadata);
  if (refs.length === 0 && (!existingRefs || existingRefs.length === 0)) {
    return metadata;
  }

  if (!metadata) {
    return { type: "normal", agentSkillRefs: dedupeAgentSkillRefs(refs) };
  }

  return {
    ...metadata,
    agentSkillRefs: mergeAgentSkillRefs(existingRefs, refs),
  };
}

export interface MCPPromptReference {
  serverName: string;
  promptName: string;
  commandKey: string;
  source: "slash" | "inline";
  arguments?: Record<string, string>;
}

export function getMcpPromptReferenceKey(serverName: string, promptName: string): string {
  return `${serverName}\u0000${promptName}`;
}

export function buildMcpPromptUserText(
  serverName: string,
  promptName: string,
  argumentText: string
): string {
  const base = `Using MCP prompt ${serverName}/${promptName}`;
  return argumentText ? `${base}: ${argumentText}` : base;
}

/**
 * Model-facing text for a skill invocation. The transcript displays the raw
 * command ("/done finish") from metadata, but the payload the model streams
 * on is this rewritten form — every dispatcher that rebuilds a skill turn
 * (send, compact-and-retry follow-up) must produce the same text, or the
 * retried turn is semantically different from the invocation that failed.
 */
export function buildSkillInvocationUserText(skillName: string, argumentText: string): string {
  return argumentText ? `Using skill ${skillName}: ${argumentText}` : `Use skill ${skillName}`;
}

export function isMcpPromptReference(value: unknown): value is MCPPromptReference {
  if (value === null || typeof value !== "object") return false;
  const ref = value as Partial<MCPPromptReference>;
  // Empty identities would make snapshot materialization fail on every
  // compact-and-retry instead of self-healing, so reject them here.
  return (
    typeof ref.serverName === "string" &&
    ref.serverName.length > 0 &&
    typeof ref.promptName === "string" &&
    ref.promptName.length > 0 &&
    typeof ref.commandKey === "string" &&
    isMcpPromptCommandKey(ref.commandKey) &&
    (ref.source === "slash" || ref.source === "inline")
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

/** muxMetadata persists as z.any(), so corrupted references require read-time filtering. */
export function sanitizeMcpPromptRefs(value: unknown): MCPPromptReference[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isMcpPromptReference).map((ref) => {
    if (ref.arguments === undefined || isStringRecord(ref.arguments)) return ref;
    // Drop malformed persisted arguments so prompt expansion can retry without them.
    const { arguments: _malformed, ...rest } = ref;
    return rest;
  });
}

export function isAgentSkillReference(value: unknown): value is AgentSkillReference {
  if (value === null || typeof value !== "object") return false;
  const ref = value as Partial<AgentSkillReference>;
  return (
    typeof ref.skillName === "string" &&
    typeof ref.scope === "string" &&
    (ref.source === "slash" || ref.source === "inline")
  );
}

export function sanitizeAgentSkillRefs(value: unknown): AgentSkillReference[] {
  return Array.isArray(value) ? value.filter(isAgentSkillReference) : [];
}

/** The skills a user row invokes: its skill refs, plus its slash command when the refs omit it. */
export function extractAgentSkillRefs(
  metadata: MuxMessageMetadata | undefined
): AgentSkillReference[] {
  if (!metadata) return [];

  const refs = sanitizeAgentSkillRefs(metadata.agentSkillRefs);
  if (metadata.type === "agent-skill") {
    const hasLegacySlashRef = refs.some(
      (ref) => ref.skillName === metadata.skillName && ref.source === "slash"
    );
    if (!hasLegacySlashRef) {
      refs.push({ skillName: metadata.skillName, scope: metadata.scope, source: "slash" });
    }
  }

  return dedupeAgentSkillRefs(refs);
}

/** Shared with the node-side ID factory so snapshot rows stay identifiable. */
export const MCP_PROMPT_SNAPSHOT_MESSAGE_ID_PREFIX = "mcp-prompt-snapshot-";

function isMcpPromptSnapshotBaseShape(
  value: unknown
): value is { serverName: string; promptName: string; invokingMessageId?: string } {
  if (value === null || typeof value !== "object") return false;
  const snapshot = value as Partial<NonNullable<MuxMetadata["mcpPromptSnapshot"]>>;
  return typeof snapshot.serverName === "string" && typeof snapshot.promptName === "string";
}

/**
 * Drops MCP prompt snapshots orphaned by a crash between snapshot persistence
 * and the user-row append: a snapshot survives only when its invoking user row
 * exists and still references the same prompt.
 */
/**
 * Drop rows stamped by pre-stream gate rejections from provider requests. The
 * transcript keeps showing them (they document what was rejected and why),
 * but the send never streamed: replaying the text would duplicate the prompt
 * once the user retries, and a PDF rejected for model incompatibility would
 * re-fail every later request it rides along in. EVERY stamped row goes, not
 * only user rows: a refused turn's surviving partial can be committed as an
 * assistant row (a fork commits the source's partial, a repair stamps a
 * promoted one) and its tool output can hold the refused project content.
 */
export function filterPreStreamRejectedRows(messages: MuxMessage[]): MuxMessage[] {
  return messages.filter((message) => message.metadata?.preStreamRejected !== true);
}

/**
 * Every row a rejected turn persisted: the keyed user row plus the contiguous
 * synthetic snapshot prefix (skill / MCP prompt / @file) written immediately
 * before it — the repository content a consent refusal exists to keep away
 * from another provider. Keys that are not user rows in `messages` (in-memory
 * quarantine ids, rows already truncated) pass through unchanged, so callers
 * can feed a mix of durable turn keys and quarantined row ids.
 */
export function collectRejectedTurnRowIds(
  messages: MuxMessage[],
  keys: Iterable<string>
): Set<string> {
  const ids = new Set<string>();
  for (const key of keys) {
    ids.add(key);
    const index = messages.findIndex((message) => message.id === key);
    if (index === -1 || messages[index].role !== "user") {
      continue;
    }
    for (let i = index - 1; i >= 0 && isTurnSnapshotPrefixRow(messages[i]); i--) {
      ids.add(messages[i].id);
    }
  }
  return ids;
}

/**
 * A synthetic row a turn persists immediately before its user row: a skill,
 * MCP prompt or @file-mention snapshot. Such rows carry repository content and
 * belong to the user row that follows them.
 */
export function isTurnSnapshotPrefixRow(message: MuxMessage): boolean {
  const metadata = message.metadata;
  return (
    metadata?.synthetic === true &&
    (metadata.agentSkillSnapshot != null ||
      metadata.mcpPromptSnapshot != null ||
      metadata.fileAtMentionSnapshot != null)
  );
}

/**
 * A user row that STARTS a turn. A stream appends synthetic user rows around a
 * turn's own — a <system-file-update> notification after it, a snapshot prefix
 * before the next — which are part of the turn they sit in, not turns of their
 * own. Synthetic rows that do start a turn (compaction requests) carry retry
 * options like any resumable turn.
 */
export function isTurnStartingUserRow(message: MuxMessage): boolean {
  return (
    message.role === "user" &&
    (message.metadata?.synthetic !== true || message.metadata.retrySendOptions != null)
  );
}

/**
 * The latest user row of `messages` when it starts a ROUTED turn — retry
 * options carrying the consent obligation or the routed compaction context,
 * the same predicate resumeStream gates on — that has no committed assistant
 * reply yet. Such a turn can still be refused and stamped by its late consent
 * gates (pre-dispatch, per-step) or by a Retry of the unanswered row, so side
 * channels and forks treat its rows (and its partial) as not yet settled.
 */
export function findUnansweredRoutedTurnRow(
  messages: readonly MuxMessage[]
): MuxMessage | undefined {
  const index = messages.findLastIndex(isTurnStartingUserRow);
  if (index === -1) {
    return undefined;
  }
  const retry = messages[index].metadata?.retrySendOptions;
  const routed = retry?.routedProjectConsent === true || retry?.compactionBaseOptions != null;
  if (!routed || messages.slice(index + 1).some(isCommittedAssistantReply)) {
    return undefined;
  }
  return messages[index];
}

/**
 * An assistant row that carries a TERMINAL reply — the turn ran to completion.
 * TurnRequestBuilder appends an EMPTY assistant placeholder when a stream
 * starts and finalizes it in place at stream end, so while the turn streams
 * the row exists with no parts; an interrupted stream commits its partial
 * output as a row flagged `partial`, and a failed one carries `error`. Neither
 * settles the turn: a Retry replays it, and a routed turn's consent gate can
 * still refuse it then. Only content (text, reasoning, a tool call, a file) on
 * a row without those marks counts.
 */
export function isCommittedAssistantReply(message: MuxMessage): boolean {
  return (
    message.role === "assistant" &&
    message.metadata?.partial !== true &&
    message.metadata?.error == null &&
    message.parts.some((part) => part.type !== "text" || part.text.trim().length > 0)
  );
}

/**
 * Rows a side-channel model call (memory harvest — possibly on another
 * provider) must never read: every stamped pre-stream rejection, plus the
 * whole turn — user row and contiguous snapshot prefix — of each quarantined
 * key AND of each stamped user row. The stamp normally covers a turn's
 * snapshot rows too; expanding from the stamped user row as well covers a
 * turn whose prefix stamp is missing (rows written before whole-turn stamping).
 */
export function excludeRejectedTurnRows(
  messages: MuxMessage[],
  quarantinedKeys: Iterable<string>
): MuxMessage[] {
  const stampedUserRowIds = messages
    .filter((message) => message.role === "user" && message.metadata?.preStreamRejected === true)
    .map((message) => message.id);
  const excluded = collectRejectedTurnRowIds(messages, [...quarantinedKeys, ...stampedUserRowIds]);
  return filterPreStreamRejectedRows(messages).filter((message) => !excluded.has(message.id));
}

export function filterOrphanedMcpPromptSnapshots(messages: MuxMessage[]): MuxMessage[] {
  // Drop only genuine expansion rows: the reserved ID prefix marks one even
  // when corruption removed its metadata, and synthetic rows with a valid
  // snapshot shape cover legacy IDs. Other rows may be corrupted with this
  // field and must survive after it is stripped.
  const isMcpSnapshotRow = (message: MuxMessage): boolean =>
    message.role === "user" &&
    (message.id.startsWith(MCP_PROMPT_SNAPSHOT_MESSAGE_ID_PREFIX) ||
      (message.metadata?.synthetic === true &&
        isMcpPromptSnapshotBaseShape(message.metadata.mcpPromptSnapshot)));

  const promptRefKeysByMessageId = new Map<string, Set<string>>();
  for (const message of messages) {
    if (message.role !== "user" || isMcpSnapshotRow(message)) continue;
    const refs = sanitizeMcpPromptRefs(message.metadata?.muxMetadata?.mcpPromptRefs);
    if (refs.length === 0) continue;
    promptRefKeysByMessageId.set(
      message.id,
      new Set(refs.map((ref) => getMcpPromptReferenceKey(ref.serverName, ref.promptName)))
    );
  }
  return messages.flatMap((message): MuxMessage[] => {
    const snapshot: unknown = message.metadata?.mcpPromptSnapshot;
    if (!isMcpSnapshotRow(message)) {
      if (snapshot === undefined || message.metadata === undefined) return [message];
      const { mcpPromptSnapshot: _stripped, ...metadata } = message.metadata;
      return [{ ...message, metadata }];
    }
    // Raw chat.jsonl bypasses oRPC sanitization. Absent or malformed expansion
    // snapshots and legacy snapshots without an invoking ID are crash orphans.
    if (!isMcpPromptSnapshotBaseShape(snapshot) || snapshot.invokingMessageId === undefined) {
      return [];
    }
    const invokingRefKeys = promptRefKeysByMessageId.get(snapshot.invokingMessageId);
    return invokingRefKeys?.has(
      getMcpPromptReferenceKey(snapshot.serverName, snapshot.promptName)
    ) === true
      ? [message]
      : [];
  });
}

export function dedupeMcpPromptRefs(refs: MCPPromptReference[]): MCPPromptReference[] {
  const deduped = new Map<string, MCPPromptReference>();
  for (const ref of refs) {
    const key = getMcpPromptReferenceKey(ref.serverName, ref.promptName);
    const existing = deduped.get(key);
    if (!existing || (existing.source === "inline" && ref.source === "slash")) {
      deduped.set(key, ref);
    }
  }
  return [...deduped.values()];
}

export function withMcpPromptRefs(
  metadata: MuxMessageMetadata | undefined,
  refs: MCPPromptReference[]
): MuxMessageMetadata | undefined {
  const existingRefs = sanitizeMcpPromptRefs(metadata?.mcpPromptRefs);
  if (existingRefs.length === 0 && refs.length === 0) {
    return metadata;
  }

  const mcpPromptRefs = dedupeMcpPromptRefs([...existingRefs, ...refs]);
  return metadata ? { ...metadata, mcpPromptRefs } : { type: "normal", mcpPromptRefs };
}

export interface BuildAgentSkillMetadataOptions {
  rawCommand: string;
  skillName: string;
  scope: AgentSkillScope;
  commandPrefix?: string;
  /** Trimmed argument text after the slash command (drives placeholder substitution). */
  arguments?: string;
}

export function buildAgentSkillMetadata(
  options: BuildAgentSkillMetadataOptions
): MuxMessageMetadata {
  return {
    type: "agent-skill",
    rawCommand: options.rawCommand,
    commandPrefix: options.commandPrefix,
    skillName: options.skillName,
    scope: options.scope,
    arguments: options.arguments,
    agentSkillRefs: [{ skillName: options.skillName, scope: options.scope, source: "slash" }],
  };
}

/**
 * Stable display-only insertion point captured while an assistant message is streaming.
 * Content lengths split merged text/reasoning parts; partIndex counts canonical adjacent-merged parts.
 */
export interface TranscriptAnchor {
  messageId: string;
  historySequence: number;
  textLength: number;
  reasoningLength: number;
  partIndex: number;
}

/**
 * A message sent from an agent-written artifact (Artifacts M5b): `window.xum.send` or a canvas
 * button, sent by the user's click in the artifact or confirmed in the host-owned strip. Only the backend sets it (generic sends
 * refuse it), so the "from artifact" label cannot be faked by typing the model-facing tag.
 */
export interface ArtifactInteractionMetadata {
  /** Pending-record id; replay skips ids already in history. */
  id: string;
  /** POSIX path relative to $XUM_SCRATCH_DIR/artifacts. */
  artifactPath: string;
  title: string;
  action: "send";
  text: string;
  /** Optional JSON payload from the artifact. */
  data?: unknown;
}

/** Answers to a non-blocking ask_user_question, delivered as a user message. */
export interface AskUserQuestionAnswerMetadata {
  toolCallId: string;
  /** Keyed by question text; an empty string means the user skipped that question. */
  answers: Record<string, string>;
}

/** Base fields common to all metadata types */
interface MuxMessageMetadataBase {
  /** Correlates a rollover continuation without replacing its original attribution. */
  rolloverId?: string;
  /** Structured review data for rich UI display (orthogonal to message type) */
  reviews?: ReviewNoteDataForDisplay[];
  /** Set by the backend only: this user message came from an artifact (Artifacts M5b). */
  artifactInteraction?: ArtifactInteractionMetadata;
  /**
   * Set by the question card: this user message delivers the answers to a non-blocking
   * ask_user_question (answerDelivery "message"). A display hint only, like Codex dropping a
   * pending question once its reply is in history: the card shows these answers instead of the
   * form. Nothing gates on it, so a missing or forged value only changes which card looks open.
   *
   * One answered call is an object (the only shape older builds read). The dock's chained form
   * answers several open calls in one message and sends an array, one entry per call; an older
   * build drops the array as malformed and keeps showing those calls as open (display-only).
   */
  askUserQuestionAnswer?: AskUserQuestionAnswerMetadata | AskUserQuestionAnswerMetadata[];
  /** Command prefix to highlight in UI (e.g., "/compact -m sonnet" or "/react-effects") */
  commandPrefix?: string;
  /**
   * Model used for the pending send (UI-only).
   *
   * We stash this so the "starting" label reflects the actual model for one-shot
   * and compaction sends instead of whatever happens to be persisted in localStorage.
   */
  requestedModel?: string;
  /**
   * All skills referenced in this user message turn (slash and/or inline).
   * Backend uses this to materialize one synthetic agentSkillSnapshot per ref
   * before the user message. Persisted refs intentionally exclude parser
   * ranges (startIndex/endIndex) because reviews, one-shots, edits, retries,
   * and slash rewrites make those ranges ambiguous. The ORPC schema keeps
   * muxMetadata loose by design, so this orthogonal field needs no schema change.
   */
  agentSkillRefs?: AgentSkillReference[];
  mcpPromptRefs?: MCPPromptReference[];
  /** Internal budget control turn; retains delegation metadata without a human prompt bubble. */
  contextBudgetContinuation?: true;
  /**
   * Set by the backend only, on a continuation of a background process's wake (a mid-stream
   * compaction's follow-up, a context-budget Continue, a turn.stop continuation): the wake's
   * delegatedWork answer, absent when its records predate it, so the continuation runs as the
   * wake did (streamContinuationMuxMetadata). Not a wake itself: no delivery scan reads it.
   */
  processWakeContinuation?: { delegatedWork?: boolean; workspaceTurnHandleId?: string };
  /** Display-only insertion point within an assistant message that was streaming. */
  transcriptAnchor?: TranscriptAnchor;
}

/** Status to display in sidebar during background operations */
export interface DisplayStatus {
  emoji: string;
  message: string;
}

export type BashMonitorFailedOperation = "readOutput" | "getExitCode";

/**
 * Compact per-record summary attached to bash monitor wake turns so the
 * transcript can render a small card (process + filter) while keeping the full
 * prompt (matched lines, task_await guidance) collapsed by default.
 */
export interface BashMonitorWakeDisplayRecord {
  /** Stable process identifier used to suppress redelivery after accepted-store write failures. */
  processId?: string;
  /** Persisted wake snapshot version; paired with processId for accepted-delivery recovery. */
  wakeUpdatedAt?: string;
  kind: "match" | "monitor-lost";
  /** Missing on legacy monitor-lost records, which represent restart losses. */
  lostReason?: "restart" | "runtime-failure";
  displayName: string;
  filter: string;
  filterExclude: boolean;
  /**
   * Present when the wake reported process settlement (exit, kill, timeout). "unknown" is the
   * backend's read-time degrade of malformed persisted metadata — still a settlement for
   * display.
   */
  terminal?: { status: "exited" | "killed" | "failed" | "unknown"; exitCode?: number };
  /**
   * Present when the wake carries a dead earlier generation's settlement whose processId was
   * re-armed by a new live process — still a settlement for display, never "monitor matched".
   */
  staleTerminal?: { status: "exited" | "killed" | "failed" | "unknown"; exitCode?: number };
}

export type MuxMessageMetadata = MuxMessageMetadataBase &
  (
    | {
        type: "context-window-rollover";
        rolloverId: string;
        reason: "on-send" | "mid-stream" | "context-exceeded";
        /**
         * Set when the model asked for this window with new_context. Kept out of `reason` so a
         * downgraded release still parses the row as an ordinary rollover (not a privacy reset).
         */
        requestedBy?: "model";
        previousWindowId: string;
        flushOpportunity: boolean;
        contextTokens: number;
        maxTokens: number;
      }
    | {
        type: "context-window-continuation";
        rolloverId: string;
      }
    | {
        type: "context-window-lead-in";
        rolloverId: string;
      }
    | {
        type: "context-budget-warning";
        contextTokens: number;
        maxTokens: number;
        budgetTokens: number;
        /** Final pre-rollover flush prompt (absent on the advance warning). */
        final?: true;
        /** Agent-led handoff request; old builds can still display it as a warning. */
        handoff?: true;
        handoffTokens?: number;
      }
    | {
        type: "compaction-request";
        rawCommand: string; // The original /compact command as typed by user (for display)
        parsed: CompactionRequestData;
        /**
         * Source of compaction request:
         * - undefined: user-initiated (/compact)
         * - idle-compaction: backend idle compaction
         * - auto-compaction: threshold-triggered compaction (on-send / mid-stream)
         */
        source?: "idle-compaction" | "auto-compaction";
        /** Transient status to display in sidebar during this operation */
        displayStatus?: DisplayStatus;
      }
    | {
        type: "compaction-summary";
        /** Distinguishes eager prefix compaction from the existing full compaction flow. */
        strategy?: "continuous";
        /**
         * Follow-up content to dispatch after compaction completes.
         * Stored on the summary so it survives crashes - the user message
         * persisted by dispatch serves as proof of completion.
         */
        pendingFollowUp?: CompactionFollowUpRequest;
      }
    | {
        type: "agent-skill";
        /** The original /{skillName} invocation as typed by user (for display) */
        rawCommand: string;
        skillName: string;
        scope: "project" | "global" | "built-in";
        /**
         * Trimmed argument text after the slash command (e.g. "123 high" for
         * "/fix-issue 123 high"). Used to substitute $ARGUMENTS/$1..$9 placeholders in
         * the materialized skill snapshot body. Absent on messages persisted before
         * this field existed; consumers treat that as "".
         */
        arguments?: string;
      }
    | {
        type: "plan-display"; // Ephemeral plan display from /plan command
        path: string;
      }
    | {
        type: "goal-cleared-summary";
      }
    | {
        // Synthetic wake-up appended when background bash monitors match output or
        // are lost to a Xum restart. The full prompt stays in the message text for
        // the model; this metadata lets the transcript render the compact card.
        type: "bash-monitor-wake";
        /** One entry per wake record in the prompt, in prompt order. */
        records: BashMonitorWakeDisplayRecord[];
        /**
         * Whether the streams that spawned the woken processes ran delegated work, so the wake
         * runs as they did (batchedDelegatedWork). Absent when a record predates the flag: the
         * wake then runs as the workspace's row says (isDelegatedWorkspace).
         */
        delegatedWork?: boolean;
        /**
         * The delegated turn whose streams spawned the woken processes, when they all name the
         * same one (batchedWorkspaceTurnHandle): the wake turn's processes are that turn's own.
         * Absent for any other wake (the user's processes, a restart, an older build's row).
         */
        workspaceTurnHandleId?: string;
        /**
         * Present when the wake reactivates an inactive sub-agent (reported or interrupted,
         * no live continuation): the fresh parent-owned continuation the woken turn runs
         * under. The row keeps its wake type, which the wake reconciler reads as proof of
         * delivery, so the turn correlation rides here instead of on a separate
         * workspace-turn-task row.
         */
        workspaceTurn?: WorkspaceTurnTaskCorrelation;
      }
    | {
        type: "goal-pause-boundary";
        /**
         * Goal this boundary pauses. Chat-tail reconciliation ignores
         * boundaries stamped for a different goal so a stale pause finalizer
         * racing a replacement cannot silently pause the newer goal (Codex P2
         * PRRT_kwDOPxxmWM6cEl4F). Optional for legacy rows, which keep the
         * old any-goal semantics.
         */
        goalId?: string;
      }
    | {
        // Payload row of the removed task_message_parent/task_message_sibling
        // tools; old histories still hold it. Another agent's bytes, stored as
        // an ASSISTANT-role synthetic row so prompt-injected output never gains
        // user-priority trust.
        type: "family-message";
      }
    | {
        type: "heartbeat-request";
        /** Synthetic heartbeat follow-ups use an explicit marker so future backend dispatch stays inspectable. */
        source?: "heartbeat";
        /** Transient status to display while the heartbeat is running. */
        displayStatus?: DisplayStatus;
        /**
         * When the schedule slot fired (epoch ms). Queue-mode busy deliveries write the
         * history row only after the running turn finishes, so the message timestamp can
         * be minutes late; fixed-interval restart anchoring must use this instead
         * (HeartbeatService.deriveInitialIntervalNextEligibleAt), matching the live
         * advanceAnchoredDeadline anchor.
         */
        firedAt?: number;
      }
    | {
        type: "normal"; // Regular messages
        /** Original user input for one-shot overrides (e.g., "/opus+high do something") — used as display content so the command prefix remains visible. */
        rawCommand?: string;
      }
    | {
        // Durable UI-only row that shows the slash command that launched a workflow run.
        // Provider requests filter this out; the completed workflow result is sent later.
        type: "workflow-trigger-display";
        rawCommand: string;
        runId: string;
      }
    | {
        // Durable UI-only assistant row containing the workflow_run card.
        // Provider requests filter this out; the completed workflow result is sent later.
        type: "workflow-run-card-display";
        runId: string;
      }
    | {
        // Provider-visible workflow result message. The transcript hides this row because the
        // user already sees the original slash command plus the workflow card.
        type: "workflow-result";
        rawCommand: string;
        runId: string;
      }
    | {
        // Internal correlation marker for full-workspace turns launched through task(kind="workspace").
        // The workspace remains a normal workspace; this metadata only lets TaskService correlate the
        // final assistant stream-end/error back to the durable workspace-turn handle.
        type: "workspace-turn-task";
        taskHandleId: string;
        ownerWorkspaceId: string;
        turnId: string;
        /**
         * Peer attribution for a peer-message wake trigger that must carry the delegated turn's
         * correlation (stream-end settlement reads this variant's type). Carrying the full
         * attribution — not just a flag — lets correlation stripping downgrade the row to plain
         * peer metadata, so the UI keeps rendering it as a machine notification, never as a
         * human prompt.
         */
        agentPeerMessageTrigger?: AgentPeerMessageMeta;
      }
    | {
        // Agent-to-agent delivery, including workspace CLI runs and follow-ups. The transcript
        // shows the sender's card; provider requests replay the payload as a tool result.
        type: "agent-peer-message";
        /** Authenticated reply address, independent of the workspace's source. */
        fromWorkspaceId: string;
        fromTitle?: string;
        /** The sender's relationship to the recipient (mirrors the envelope enum). */
        relationship: AgentMessageRelationship;
        /** Payload only: an agent started this workspace with `xum run`, not a later send. */
        workspaceAssignment?: true;
        /** Trigger rows only: history ID of the payload row (see AgentPeerMessageMeta). */
        payloadMessageId?: string;
      }
    | {
        // Native plan review record (src/common/utils/planReview). The <mux_plan_review>
        // envelope stays in the message text; this metadata mirrors the record identity so
        // filters and the UI never re-parse it. `feedback` rows are real user messages the
        // model receives; every other kind is hidden UI state (see isPlanReviewRecordMessage).
        type: "plan-review";
        kind: PlanReviewRecordKind;
        recordId: string;
        snapshotId?: string;
        threadId?: string;
        feedbackId?: string;
      }
  );

/** Rollover internals do not make an otherwise empty window eligible for another reset. */
export function isTokenBudgetInternalMessage(message: MuxMessage): boolean {
  const type = message.metadata?.muxMetadata?.type;
  return (
    type === "context-window-lead-in" ||
    type === "context-budget-warning" ||
    (message.metadata?.synthetic === true &&
      message.metadata.muxMetadata?.contextBudgetContinuation === true)
  );
}

/** Token Budget warning rows are advisory notices, never a turn's trigger or request. */
export function isContextBudgetWarningMessage(message: MuxMessage): boolean {
  return message.metadata?.muxMetadata?.type === "context-budget-warning";
}

export function isRolloverBoundary(message: MuxMessage): boolean {
  return (
    message.metadata?.contextBoundaryKind === "reset" &&
    message.metadata.muxMetadata?.type === "context-window-rollover"
  );
}

/** Correlation identifying which delegated workspace turn a stream belongs to. */
export interface WorkspaceTurnTaskCorrelation {
  taskHandleId: string;
  ownerWorkspaceId: string;
  turnId: string;
}

/**
 * Parse untyped muxMetadata (from persisted history or live stream info) into a
 * workspace-turn correlation. Returns null unless the value is a well-formed
 * "workspace-turn-task" marker, or a "bash-monitor-wake" marker carrying one (a wake
 * that reactivated an inactive sub-agent). Callers use this to attribute a workspace's
 * active stream to a specific delegated turn (e.g. archive interruption must not stop a
 * user stream that replaced an ended delegated stream).
 */
export function parseWorkspaceTurnTaskCorrelation(
  muxMetadata: unknown
): WorkspaceTurnTaskCorrelation | null {
  if (typeof muxMetadata !== "object" || muxMetadata == null || Array.isArray(muxMetadata)) {
    return null;
  }
  const marker = muxMetadata as Record<string, unknown>;
  const source =
    marker.type === "workspace-turn-task"
      ? marker
      : marker.type === "bash-monitor-wake"
        ? marker.workspaceTurn
        : null;
  if (typeof source !== "object" || source == null || Array.isArray(source)) {
    return null;
  }
  const data = source as Record<string, unknown>;
  const taskHandleId = typeof data.taskHandleId === "string" ? data.taskHandleId.trim() : "";
  const ownerWorkspaceId =
    typeof data.ownerWorkspaceId === "string" ? data.ownerWorkspaceId.trim() : "";
  const turnId = typeof data.turnId === "string" ? data.turnId.trim() : "";
  if (taskHandleId.length === 0 || ownerWorkspaceId.length === 0 || turnId.length === 0) {
    return null;
  }
  return { taskHandleId, ownerWorkspaceId, turnId };
}

export function isSameWorkspaceTurnTaskCorrelation(
  first: WorkspaceTurnTaskCorrelation,
  second: WorkspaceTurnTaskCorrelation
): boolean {
  return (
    first.taskHandleId === second.taskHandleId &&
    first.ownerWorkspaceId === second.ownerWorkspaceId &&
    first.turnId === second.turnId
  );
}

export function getCompactionFollowUpContent(
  metadata?: MuxMessageMetadata
): CompactionRequestData["followUpContent"] | undefined {
  // Keep follow-up extraction centralized so callers don't duplicate legacy handling.
  if (!metadata || metadata.type !== "compaction-request") {
    return undefined;
  }

  // Malformed persisted compaction metadata has no recoverable follow-up content.
  const parsed: unknown = metadata.parsed;
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }

  // Legacy compaction requests stored follow-up content in `continueMessage`.
  const legacyParsed = parsed as CompactionRequestData & {
    continueMessage?: CompactionRequestData["followUpContent"];
  };
  return legacyParsed.followUpContent ?? legacyParsed.continueMessage;
}

/** Type for compaction-summary metadata variant */
export type CompactionSummaryMetadata = Extract<MuxMessageMetadata, { type: "compaction-summary" }>;

/** Type guard for compaction-summary metadata */
export function isCompactionSummaryMetadata(
  metadata: MuxMessageMetadata | undefined
): metadata is CompactionSummaryMetadata {
  return metadata?.type === "compaction-summary";
}

export interface PersistedToolModelUsage {
  toolName: string;
  toolCallId?: string;
  timestamp?: number;
  model: string;
  /** Resolved pricing model for token/cost metadata lookups when the tool model uses Treat as mapping. */
  metadataModel?: string;
  usage: LanguageModelV2Usage;
  providerMetadata?: Record<string, unknown>;
}

/**
 * PersistedToolModelUsage.toolName marker for a refused fallback attempt.
 * Analytics keys on this exact string (events.tool_name), the sidecar flatten
 * path uses it to relabel refusal usage as "refused_stream", and the session
 * ledger rebuild uses it to skip zero-usage refusal markers (which exist only
 * so analytics can count refused attempts, never as ledger entries).
 */
export const MODEL_FALLBACK_REFUSAL_TOOL_NAME = "model_fallback_refusal";

/** True when any token counter on the usage payload is positive. */
export function hasTokenUsage(
  usage: LanguageModelV2Usage | undefined
): usage is LanguageModelV2Usage {
  return (
    usage !== undefined &&
    ((usage.inputTokens ?? 0) > 0 ||
      (usage.outputTokens ?? 0) > 0 ||
      (usage.totalTokens ?? 0) > 0 ||
      (usage.cachedInputTokens ?? 0) > 0 ||
      (usage.reasoningTokens ?? 0) > 0)
  );
}

/** A block McpAppContextRecord.after records. */
export interface McpAppContextAfterBlock {
  text: string;
  /**
   * How many of the agent switch notes sent after the row (MuxMetadata.agentTransition) went out
   * before this block, so a rebuild sends the notes and the blocks in the order they went out.
   */
  notes: number;
}

/** MuxMetadata.mcpAppContext: the MCP Apps context blocks sent at a row. */
export interface McpAppContextRecord {
  /** The block sent before this user row's text, when the row first went out. */
  before?: string;
  /**
   * Blocks sent right after this row once it had gone out, in order: a context that changed
   * before a request that resumed or retried the turn this row ends. After a partial reply they
   * follow its [CONTINUE] sentinel.
   */
  after?: McpAppContextAfterBlock[];
}

/** One plugin's message.send context for a user row (see MuxMetadata.pluginHookContext). */
export interface PluginHookContextEntry {
  pluginId: string;
  text: string;
}

/**
 * Record of a model-fallback chain application. `requestedModel` is the model
 * originally asked for; `refusedModels` lists every model that refused, in
 * chain order (the requested model is always the first entry). The effective
 * (answering) model is recorded separately as the message's `model`.
 */
/** MuxMetadata.volatileSystemTail: where a turn sent the volatile system tail, and its text. */
export interface VolatileSystemTailRecord {
  text: string;
  placement: "system" | "row";
}

/** A turn's system-section records (prompt-cache mechanism 10), as its assistant row holds them. */
export const SYSTEM_SECTION_RECORD_FIELDS = [
  "volatileSystemTail",
  "customInstructions",
  "skillIndex",
  "toolInstructions",
] as const;
export type SystemSectionRecords = Pick<MuxMetadata, (typeof SYSTEM_SECTION_RECORD_FIELDS)[number]>;

/** MuxMetadata.agentTransition: an agent switch note a request sent, and the agent it ran under. */
export interface AgentTransitionRecord {
  agentId: string;
  text: string;
  /**
   * The note went right before this row, the user row of the turn that switched (the user's text
   * last); without it, after the row (and after its [CONTINUE] sentinel).
   */
  before?: true;
}

export interface ModelFallbackRecord {
  requestedModel: string;
  refusedModels: string[];
}

export interface ContextBudgetRejectedMessage {
  role: "user" | "assistant";
  parts: MuxMessage["parts"];
  metadata?: Omit<MuxMetadata, "contextBudgetRejectedMessage">;
}

// Our custom metadata type
export interface MuxMetadata {
  /** Stop replaced by this durably accepted row; its enclosing id/sequence identify the receipt. */
  compactionReplacementNonce?: string;
  /** Highest persisted history sequence included in the provider request that produced this assistant. */
  requestHistorySequence?: number;
  historySequence?: number; // Assigned by backend for global message ordering (required when writing to history)
  /** Provider step boundaries in parts, persisted so continuous compaction can keep complete steps. */
  stepStartPartIndices?: number[];
  duration?: number;
  ttftMs?: number; // Time-to-first-token measured from stream start; omitted when unavailable
  finishReason?: string; // Provider/model finish reason for the final step (e.g. stop, length)
  stopCause?: StreamStopCause;
  /** @deprecated Legacy base mode derived from agent definition. */
  mode?: AgentMode;
  timestamp?: number;
  model?: string;
  /** Resolved pricing model for token/cost metadata lookups when the selected model uses Treat as mapping. */
  metadataModel?: string;
  /** Effective thinking/reasoning level used for this response (after model policy clamping). */
  thinkingLevel?: ThinkingLevel;
  routeProvider?: string;
  /**
   * Legacy marker for usage that the app classified as subscription-covered.
   * The UI preserves token counts and $0 costs for these historical records.
   */
  costsIncluded?: boolean;
  // Total usage across all steps (for cost calculation)
  usage?: LanguageModelV2Usage;
  // Last step's usage only (for context window display - inputTokens = current context size)
  contextUsage?: LanguageModelV2Usage;
  // Aggregated provider metadata across all steps (for cost calculation)
  providerMetadata?: Record<string, unknown>;
  // Per-tool invocation usage snapshots recorded during this assistant turn.
  toolModelUsages?: PersistedToolModelUsage[];
  /**
   * Present when a configured model-fallback chain was applied after a
   * provider refusal. `model` records the effective (answering) model; this
   * records the originally requested model and the models that refused, in
   * order. Refused-attempt token usage is attributed via toolModelUsages.
   */
  modelFallback?: ModelFallbackRecord;
  /** Present when the composer's Auto entry classified this turn's difficulty. */
  autoModelRouting?: AutoModelRoutingRecord;
  /**
   * Receipt of an Anthropic thinking strip: a request of this turn sent earlier thinking
   * without its blocks (signature repair, in-turn prefix change, or server-tool containment).
   * Preserved thinking binds each block to its prefix, and putting removed blocks back
   * invalidates every later block, so request building keeps the removed blocks out until the
   * next compaction or reset boundary. Where the strip ends: anthropicThinkingReplayFromStep.
   */
  anthropicThinkingReplay?: "off";
  /**
   * Where the receipt's strip ends, so later requests keep the thinking the turn kept sending
   * (prompt-cache prefix, mechanism 11). A number is a step of THIS row (an index into
   * stepStartPartIndices): earlier rows and this row's earlier steps lose their Anthropic
   * thinking, this step and later keep it. "end": this row loses all of it (#5887 server
   * tool). Rows after this one keep theirs. Absent (older builds): every row of the segment
   * loses it.
   */
  anthropicThinkingReplayFromStep?: number | "end";
  /**
   * The volatile system-prompt tail (MCP warning, context-window ids) this
   * turn's request sent (prompt-cache mechanism 10). "system": at the end of the system
   * prompt, where it stays frozen for the rest of the context segment. "row": as a
   * mid-conversation system row right before this row, because the tail changed inside the
   * segment. See src/node/utils/messages/volatileSystemTail.ts.
   */
  volatileSystemTail?: VolatileSystemTailRecord;
  /**
   * The `<custom-instructions>` block (AGENTS.md files, project instructions) this turn's
   * request sent, with the same rule as volatileSystemTail: "system" freezes it in the cached
   * system prompt for the rest of the segment, "row" sent a changed block as a system row
   * right before this row. Without it an AGENTS.md change rewrote the whole cached history.
   */
  customInstructions?: VolatileSystemTailRecord;
  /**
   * The "Available skills" index of the agent_skill_read tool description this turn's request
   * sent, with the same rule: "system" freezes it in the cached tool block for the segment,
   * "row" sent a changed index as a system row right before this row.
   */
  skillIndex?: VolatileSystemTailRecord;
  /**
   * The `Tool: <name>` instructions the tool descriptions of this turn's request sent (text: the
   * JSON map of tool to instructions, "" for none), with the same rule as skillIndex.
   */
  toolInstructions?: VolatileSystemTailRecord;
  /**
   * The agent switch notes requests sent next to this row, in the order they went out
   * (injectAgentTransition): right before it, the user row a switch turn's send wrote
   * (AgentTransitionRecord.before), else right after it, the newest row a resume sent. A note's
   * tools and plan change later, so every rebuild puts these texts back here instead of writing
   * the note again. Written before the request goes out, so the row holds it even when the turn
   * leaves no reply row.
   */
  agentTransition?: AgentTransitionRecord[];
  /**
   * This turn's requests were built with dropToolMedia (the retry after a 413 and every request
   * until a turn completes): they sent the tool media of every row before this one as omission
   * notes. Every later request sends the same notes for those rows (droppedToolMediaCallIds), so
   * the prefix the retry sent holds and the media that drew the 413 stays out. Written on the
   * placeholder row before the request goes out, and with the turn's metadata after it.
   */
  toolMediaDropped?: boolean;
  // Last step's provider metadata (for context window cache display)
  contextProviderMetadata?: Record<string, unknown>;
  systemMessageTokens?: number; // Token count for system message sent with this request (calculated by AIService)
  partial?: boolean; // Whether this message was interrupted and is incomplete
  /**
   * On a partial assistant row: a request ended with the [CONTINUE] sentinel after this row (a
   * resume or a retry), written before that request was sent (recordRequestRows). The sentinel
   * is request-only, so without this record a rebuild drops it once a user row follows this row,
   * and the request no longer starts with the bytes the resume sent (prompt cache).
   */
  continueSent?: true;
  /**
   * partial.json only, never a chat.jsonl row: the provider finished this turn but its final
   * history write failed, so the kept partial is a completed reply, not an interrupted one
   * (#5322). Read it through isStreamFinalizedPartial.
   */
  streamFinalized?: boolean;
  synthetic?: boolean; // Whether this message was synthetically generated (e.g., [CONTINUE] sentinel)
  /**
   * For queue-dispatched user turns: when the user last added to the queued
   * entry. The row `timestamp` is stamped at dispatch (after the blocking turn
   * ends), so goal safety needs this to durably tell messages typed before a
   * mid-turn goal existed from genuine interventions against a visible goal.
   */
  enqueuedAtMs?: number;
  /**
   * Ids of the sends this row accepted (idempotent sends): one per send, several for a queued
   * batch. A row on disk is the only evidence that a send was accepted, so the history write
   * path refuses to append a second row for an id listed here (see sendIds.ts).
   */
  sendIds?: string[];
  /**
   * Per send id: a digest of the submitted payload, fixed when the id was first assigned. A
   * retry under a known id with a different digest is a conflict, not a duplicate. A joined
   * batch row cannot recover each payload, hence one digest per id.
   */
  sendDigests?: Record<string, string>;
  /**
   * UI hint: show in the chat UI even when synthetic.
   *
   * Synthetic messages are hidden by default because most are for model context only.
   * Set this flag for synthetic notices that should be visible to users.
   */
  uiVisible?: boolean;
  /** Display-only input rejected by the token-budget gate before provider submission. */
  contextBudgetRejected?: true;
  /** Inert original content for transcript display only; never restore it for provider requests. */
  contextBudgetRejectedMessage?: ContextBudgetRejectedMessage;
  /** Accepted snapshots and assistant payloads that must travel with this turn on retry. */
  requestPreludeMessageIds?: string[];
  /** Display-only insertion point within an assistant message that was streaming. */
  transcriptAnchor?: TranscriptAnchor;
  error?: string; // Error message if stream failed
  errorType?: StreamErrorType; // Error type/category if stream failed
  // Compaction source: "user" (manual /compact), "idle" (auto-triggered summary),
  // "heartbeat" (synthetic heartbeat reset boundary), or legacy boolean `true`.
  // Readers should use helper: isCompacted = compacted !== undefined && compacted !== false
  compacted?: "user" | "idle" | "heartbeat" | boolean;
  /**
   * Provenance stamp on a summary row — a compaction summary of any form
   * (user/idle summary, continuous boundary, heartbeat reset boundary) or an
   * abandoned-branch summary. TRUE: the summarized rows carried
   * repository-controlled PROJECT skill content, and the summary is ordinary
   * assistant text that may quote it, so it inherits the rows' consent
   * obligation (the routed-request scan treats it like a project snapshot
   * row; an untrusted workspace's request copy withholds its text). FALSE:
   * verified clean at summarization. UNDEFINED on a summary row: written by a
   * build that did not track provenance — unknown, treated as TRUE across the
   * trust boundary until a newer summary replaces it. Sticky across chained
   * summaries.
   *
   * The same TRUE stamp marks two other rows whose text is project-derived by
   * a channel the row scan cannot see: a server-generated USER row (a child
   * task's report, a forwarded agent message, the opening
   * prompt a parent authored for a child) and an ordinary ASSISTANT turn whose
   * request advertised project skill descriptions in a tool description under
   * trust. Both are withheld whole from a request that excludes project skill
   * content. UNDEFINED on such rows means clean (they are stamped at write).
   */
  carriesProjectSkillContent?: boolean;
  /**
   * Monotonic compaction epoch identifier.
   *
   * Legacy histories may omit this; compaction code backfills by counting historical compacted summaries.
   */
  compactionEpoch?: number;
  /**
   * Durable boundary marker for compaction summaries.
   *
   * This lets downstream logic identify compaction boundaries without mutating history.
   */
  compactionBoundary?: boolean;
  /** Exact composed publication occurrence, shared with the pending file writeId. */
  compactionPublicationId?: string;
  /** Captured generation of this publication; legacy rewrites must not inherit it. */
  compactionPublicationGeneration?: string | null;
  /** Durable provider-context boundary kind. Existing compaction rows are also boundaries via compactionBoundary. */
  contextBoundaryKind?: PersistedContextBoundaryKind;
  toolPolicy?: ToolPolicy; // Tool policy active when this message was sent (user messages only)
  disableWorkspaceAgents?: boolean; // Whether workspace-local agent files were disabled for this user turn
  /** Snapshot of send options used for this user turn (for startup retry recovery). */
  retrySendOptions?: StartupRetrySendOptions;
  /**
   * Stamped on user rows persisted by pre-stream gate rejections
   * (preserveRejectedManualSend): the send never streamed and must never be
   * replayed by startup recovery — atomic with the row, unlike the
   * preference-file abandon marker which can be lost to a crash between the
   * two writes.
   */
  preStreamRejected?: boolean;
  agentId?: string; // Agent id active when this message was sent (assistant messages only)
  /** The turn ran in bash-only mode (toolMode.ts); absent for every other mode. Assistant rows only. */
  toolMode?: "bashOnly";
  cmuxMetadata?: MuxMessageMetadata; // Command metadata persisted for legacy message formats
  muxMetadata?: MuxMessageMetadata; // Command metadata used by both frontend and backend message flows
  /** Persisted discriminator for synthetic user turns created by the active-goal loop. */
  kind?: "goal_continuation" | "goal_budget_limit";
  /**
   * Goal identity for `kind` rows. Chat-tail reconciliation only accepts a
   * continuation row as "goal is active" evidence when it was dispatched for
   * the goal being reconciled — a replaced goal's continuation must not
   * reactivate its successor (Codex P2 PRRT_kwDOPxxmWM6cH3kV). Legacy rows
   * without a goalId keep the old any-goal semantics.
   */
  goalId?: string;
  /**
   * Automatic sub-agent turn provenance (see TaskTurnKind), stamped by TaskService sends.
   * Separate from `kind` because a task turn is not a goal-loop row for chat-tail
   * reconciliation.
   */
  taskTurnKind?: TaskTurnKind;
  /**
   * Set when the send that wrote this row launched its turn (a user's send, a task's start or a
   * delegated turn's start): the row's own id. Its agent's tools are recorded as the workspace's
   * launch tool policy, which every other send runs within (launchToolPolicy.ts). A copy of the
   * row under a new id (a token budget recovery or rollover) keeps this id, so it is the same
   * launch, never a new one.
   */
  launchId?: string;
  /**
   * Context that message.send prompt hooks (Codex UserPromptSubmit `additionalContext`) added
   * for this user row. Request building renders it into this message's content
   * (renderPluginHookContextForProvider), never into the system prompt, so the cached prefix
   * stays stable and later turns keep it. Not shown in the user's bubble.
   */
  pluginHookContext?: PluginHookContextEntry[];
  /**
   * The MCP Apps model context blocks (`<mcp-app-context>`) sent at this row. Every later
   * request sends them there again (placeRequestContext), so the cached prefix stays the same,
   * until a new block comes past the context budget: from that request on, the blocks before it
   * stay recorded here but no longer go out (withinContextBudget).
   * Request-only: never shown in the user's bubble. The oRPC message schema leaves it out.
   */
  mcpAppContext?: McpAppContextRecord;

  /**
   * ACP-only correlation id propagated through stream events so prompt() can
   * match terminal events to the originating ACP request in shared workspaces.
   */
  acpPromptId?: string;

  /**
   * Marks a sanitized copy of a pre-compaction message re-appended after its
   * compaction boundary (continuous compaction) so the model keeps the recent
   * tail verbatim. Copies are synthetic (UI-hidden — the originals remain
   * visible above the boundary) and carry no usage/cost metadata so session
   * usage rebuilds never double-count them.
   */
  rlmPreservedTailCopy?: boolean;

  /**
   * @file mention snapshot token(s) this message provides content for.
   * Marks send-time materialized snapshot rows (the only @mention expansion
   * path); requests are built purely from history, so these rows carry the
   * file content and preserve prompt cache stability across turns.
   */
  fileAtMentionSnapshot?: string[];

  /**
   * Agent skill snapshot metadata for synthetic messages that inject skill bodies.
   */
  agentSkillSnapshot?: {
    skillName: string;
    scope: AgentSkillScope;
    sha256: string;
    /**
     * YAML frontmatter for the resolved skill (no `---` delimiters).
     * Optional for backwards compatibility with older histories.
     */
    frontmatterYaml?: string;
  };
  mcpPromptSnapshot?: {
    serverName: string;
    promptName: string;
    commandKey: string;
    /** Missing legacy values are treated as crash orphans. */
    invokingMessageId?: string;
    description?: string;
  };
}

// Extended tool part type that supports interrupted tool calls (input-available state)
// Standard AI SDK ToolUIPart only supports output-available (completed tools)
// Uses discriminated union: output is required when state is "output-available", absent when "input-available"
export type MuxToolPart = z.infer<typeof MuxToolPartSchema> & {
  /**
   * Gemini thought signatures for replay, keyed by the providerOptions
   * namespace of the client that received them. Gemini rejects a current-turn
   * function call replayed without its signature, so a rebuild from history
   * (retry, resume) needs them. Like reasoning replay data, this is kept out of
   * the wire schema; attachToolCallReplayMetadata sends it to the same
   * namespace only.
   */
  providerOptions?: ToolCallReplayMetadata;
};

export type ToolCallReplayMetadata = Partial<
  Record<
    typeof CODER_GOOGLE_PROVIDER_OPTIONS_NAMESPACE | "google" | "googleVertex",
    { thoughtSignature: string }
  >
>;

// Text part type
export interface MuxTextPart {
  type: "text";
  text: string;
  timestamp?: number;
}

// Reasoning part type for extended thinking content
export interface MuxReasoningPart {
  type: "reasoning";
  text: string;
  timestamp?: number;
  /**
   * Anthropic thinking block signature for replay.
   * Required to send reasoning back to Anthropic - the API validates signatures
   * to ensure thinking blocks haven't been tampered with. Reasoning without
   * signatures will be stripped before sending to avoid "empty content" errors.
   */
  signature?: string;
  /**
   * Persisted replay data for reasoning parts. The SDK's convertToModelMessages
   * only reads `providerMetadata` from UI parts, so attachReasoningReplayMetadata
   * mirrors this field there at request time so reasoning can be replayed:
   * - Anthropic: { anthropic: { signature } }
   * - OpenAI/xAI Responses (esp. store=false/ZDR): itemId + reasoningEncryptedContent
   *   so the next turn can restore encrypted reasoning without server-side storage.
   * - Google: { google: { thoughtSignature } }
   * - Google Vertex AI: { googleVertex: { thoughtSignature } }
   */
  providerOptions?: {
    anthropic?: {
      signature?: string;
      /**
       * Anthropic `redacted_thinking` data. The SDK replays the part as a
       * redacted_thinking block when there is no signature.
       */
      redactedData?: string;
    };
    openai?: {
      itemId?: string;
      reasoningEncryptedContent?: string | null;
    };
    xai?: {
      itemId?: string;
      reasoningEncryptedContent?: string | null;
    };
    google?: {
      thoughtSignature?: string;
    };
    googleVertex?: {
      thoughtSignature?: string;
    };
  };
}

// File part type for multimodal messages (matches AI SDK FileUIPart)
export interface MuxFilePart {
  type: "file";
  mediaType: string; // IANA media type, e.g., "image/png", "application/pdf"
  url: string; // Data URL (e.g., "data:application/pdf;base64,...") or hosted URL
  filename?: string; // Optional filename
  /**
   * Part-level metadata convertToModelMessages forwards as FilePart.providerOptions.
   * Used to mark request-only synthetic tool-media parts (see
   * SYNTHETIC_TOOL_MEDIA_PART_METADATA in toolResultAttachments.ts) so per-step
   * transforms can evict the oldest ones under the request-wide media cap
   * instead of treating them like immutable user uploads (r34).
   */
  providerMetadata?: Record<string, Record<string, unknown>>;
}

// XumMessage extends UIMessage with our metadata and custom parts
// Supports text, reasoning, file, and tool parts (including interrupted tool calls)
export type MuxMessage = Omit<UIMessage<MuxMetadata, never, never>, "parts"> & {
  parts: Array<MuxTextPart | MuxReasoningPart | MuxFilePart | MuxToolPart>;
};

// DisplayedMessage represents a single UI message block
// This is what the UI components consume, splitting complex messages into separate visual blocks
export type DisplayedMessage =
  | {
      type: "user";
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID for history operations
      content: string;
      /**
       * Command prefix to highlight in the UI (e.g. "/compact -m sonnet" or "/react-effects").
       * Only set when a slash command was processed.
       */
      commandPrefix?: string;
      fileParts?: FilePart[]; // Optional attachments
      historySequence: number; // Global ordering across all messages
      isSynthetic?: boolean;
      /**
       * Presentation-only row for a first send that is not persisted yet (workspace creation).
       * Never backed by history, so it cannot be edited, forked, or navigated to.
       */
      isPendingSend?: true;
      /** True only for synthetic messages intentionally rendered in the normal transcript. */
      isUiVisible?: boolean;
      /** Durable terminal rejection: keep visible, but never retry this or an older turn. */
      contextBudgetRejected?: true;
      timestamp?: number;
      /** True for synthetic user turns created by the active-goal continuation loop. */
      isGoalContinuation?: boolean;
      /** True for the one-shot wrap-up turn after a goal continuation exhausts its budget. */
      isBudgetLimitWrapup?: boolean;
      /**
       * True for an authentic plan-review feedback row. Generic editing is disabled for it: an edit
       * resends only the envelope text, which is neutralized as an untrusted lookalike, so the
       * threads this feedback opened would silently vanish from review state.
       */
      isPlanReviewFeedback?: true;
      /** True when this row is loaded above the latest Context Boundary and must not mutate active context. */
      isBeforeLatestContextBoundary?: boolean;
      /** Present when this message invoked an agent skill or MCP prompt via slash command. */
      agentSkill?: {
        skillName: string;
        scope: AgentSkillScope;
        /** Trimmed slash-command argument text; preserved so compaction retry can rebuild metadata. */
        arguments?: string;
        /**
         * Optional snapshot content attached later by message aggregation (e.g. tooltips).
         * Not persisted on the user message itself.
         */
        snapshot?: {
          frontmatterYaml?: string;
          body?: string;
        };
      };
      /** Preserved so compaction retry can rematerialize MCP prompt invocations. */
      mcpPromptRefs?: MCPPromptReference[];
      /** Preserved so compaction retry can rematerialize inline skill references. */
      agentSkillRefs?: AgentSkillReference[];
      /**
       * Inline skill and MCP prompt snapshots are derived from prior synthetic messages.
       * They are not persisted on the user message itself.
       */
      inlineSkillSnapshots?: InlineSkillSnapshotMap;
      /** Present when this message is a /compact command */
      compactionRequest?: {
        parsed: CompactionRequestData;
      };
      /** Structured review data for rich UI display (from muxMetadata) */
      reviews?: ReviewNoteDataForDisplay[];
      /** Message sent from an artifact (from muxMetadata); drives the "from artifact" pill. */
      artifactInteraction?: ArtifactInteractionMetadata;
      /** Answers to non-blocking ask_user_question calls, one entry per call (from muxMetadata). */
      askUserQuestionAnswers?: AskUserQuestionAnswerMetadata[];
      /** Present when this synthetic turn is a background bash monitor wake-up. */
      bashMonitorWake?: {
        records: BashMonitorWakeDisplayRecord[];
      };
      /**
       * True for the fixed user-role notification that wakes a peer-message recipient (the
       * payload itself is a separate assistant row). Excluded from human-prompt navigation.
       */
      agentPeerMessageTrigger?: true;
      /**
       * Trigger rows that name their payload row: lets the transcript fold this notification
       * into the payload's agent-message card once that card is actually rendered.
       */
      agentPeerTriggerPayload?: { payloadMessageId: string; fromWorkspaceId: string };
      /** Synthetic flush warning; displayed as a machine row, not a human prompt. */
      contextBudgetWarning?: {
        contextTokens: number;
        maxTokens: number;
        /** Final pre-rollover flush prompt rather than the advance warning. */
        final: boolean;
        /** Agent-led handoff request rather than the advance warning. */
        handoff: boolean;
      };
    }
  | {
      type: "assistant";
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID for history operations
      content: string;
      historySequence: number; // Global ordering across all messages
      isStreaming: boolean;
      isPartial: boolean; // Whether this message was interrupted
      isLastPartOfMessage?: boolean; // True if this is the last part of a multi-part message
      isCompacted: boolean; // Whether this is a compacted summary
      isIdleCompacted: boolean; // Whether this compaction was auto-triggered due to inactivity
      /** True when this assistant row predates the latest Context Boundary. */
      isBeforeLatestContextBoundary?: boolean;
      model?: string;
      routeProvider?: string;
      /** Present when a fallback model answered after the requested model refused. */
      modelFallback?: ModelFallbackRecord;
      /** Present when the composer's Auto entry routed this turn by difficulty. */
      autoModelRouting?: AutoModelRoutingRecord;
      agentId?: string; // Agent id active when this message was sent (assistant messages only)
      /** @deprecated Legacy base mode derived from agent definition. */
      mode?: AgentMode;
      timestamp?: number;
      tokens?: number;
      /** Presentation hint for smooth streaming — indicates if this is live or replayed content. */
      streamPresentation?: {
        source: "live" | "replay";
      };
      /**
       * Present when this synthetic assistant row is an intra-tree agent peer message payload
       * (delivered as an assistant pre-turn row so peer bytes never gain user-role authority).
       */
      agentPeerMessage?: {
        fromWorkspaceId: string;
        fromTitle?: string;
        relationship: AgentMessageRelationship;
      };
      /**
       * Present when this text holds an agent-message tag that no send wrote: the agent wrote it,
       * so it is not a delivered message.
       */
      isUndeliveredEnvelope?: true;
    }
  | {
      type: "tool";
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID for history operations
      toolCallId: string;
      toolName: string;
      args: unknown;
      result?: unknown;
      status: "pending" | "executing" | "completed" | "failed" | "interrupted" | "redacted";
      isPartial: boolean; // Whether the parent message was interrupted
      historySequence: number; // Global ordering across all messages
      isLastPartOfMessage?: boolean; // True if this is the last part of a multi-part message
      timestamp?: number;
      /**
       * When the tool's execute() actually began running. Parallel tool calls are
       * serialized, so this can be much later than `timestamp`; elapsed timers must
       * start here (and stay hidden while the call is still queued).
       */
      executionStartedAt?: number;
      /** Durable workflow run attachment recovered from partial history. */
      workflowRun?: MuxToolPart["workflowRun"];
      /** Host-authored MCP identity frozen for this call (display only, never relabeled). */
      mcpServer?: MuxToolPart["mcpServer"];
      // Nested tool calls of a code_execution part, as builds that had programmatic tool calling
      // saved them. input is optional to mirror NestedToolCallSchema: zero-arg kernel calls
      // were persisted without an input key.
      nestedCalls?: Array<{
        toolCallId: string;
        toolName: string;
        input?: unknown;
        output?: unknown;
        state: "input-available" | "output-available" | "output-redacted";
        failed?: boolean;
        timestamp?: number;
        /** Durable run identity for nested workflow tool calls (see NestedToolCallSchema). */
        workflowRun?: MuxToolPart["workflowRun"];
        /** Frozen MCP identity captured for this nested call (see NestedToolCallSchema). */
        mcpServer?: MuxToolPart["mcpServer"];
      }>;
    }
  | {
      type: "reasoning";
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID for history operations
      content: string;
      historySequence: number; // Global ordering across all messages
      isStreaming: boolean;
      isPartial: boolean; // Whether the parent message was interrupted
      isLastPartOfMessage?: boolean; // True if this is the last part of a multi-part message
      /** True when this is the only renderable content in the parent assistant message
       *  (no text or tool parts). Used to suppress auto-collapse so a reasoning-only
       *  turn (e.g. one truncated mid-thinking by max_tokens) doesn't visually disappear
       *  the moment the stream ends. */
      isOnlyMessageContent?: boolean;
      timestamp?: number;
      tokens?: number; // Reasoning tokens if available
      /** Presentation hint for smooth streaming — indicates if this is live or replayed content. */
      streamPresentation?: {
        source: "live" | "replay";
      };
    }
  | {
      type: "stream-error";
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID for history operations
      error: string; // Error message
      errorType: StreamErrorType; // Error type/category
      historySequence: number; // Global ordering across all messages
      timestamp?: number;
      model?: string;
      errorCount?: number; // Number of consecutive identical errors merged into this message
    }
  | {
      type: "compaction-boundary";
      id: string; // Display ID for UI/React keys
      historySequence: number; // Sequence of the compaction summary this boundary belongs to
      timestamp?: number;
      boundaryKind?: ContextBoundaryKind;
      /** Distinguishes automatic rollover from a manual reset without changing boundary semantics. */
      contextWindowRollover?: true;
      position: "start" | "end";
      compactionEpoch?: number;
      strategy?: CompactionSummaryMetadata["strategy"];
    }
  | {
      type: "history-hidden";
      id: string; // Display ID for UI/React keys
      hiddenCount: number; // Number of messages hidden
      historySequence: number; // Global ordering across all messages
      /** Breakdown of omitted message types (when truncating for performance). */
      omittedMessageCounts?: {
        tool: number;
        reasoning: number;
      };
    }
  | {
      type: "workspace-init";
      id: string; // Display ID for UI/React keys
      historySequence: number; // -1 for the creation card placed after the first displayed user turn
      status: "running" | "success" | "error";
      hookPath: string; // Project path being initialized
      lines: Array<{ line: string; isError: boolean; step?: boolean }>;
      progress: { label: string; percent: number } | null;
      exitCode: number | null; // Final exit code (null while running)
      timestamp: number;
      durationMs: number | null; // Duration in milliseconds (null while running)
      truncatedLines?: number; // Number of lines dropped from middle when output was too long
    }
  | {
      type: "plan-display"; // Ephemeral plan display from /plan command
      id: string; // Display ID for UI/React keys
      historyId: string; // Original XumMessage ID (same as id for ephemeral messages)
      content: string; // Plan markdown content
      path: string; // Path to the plan file
      historySequence: number; // Global ordering across all messages
    };

/** Convenience type alias for user-role DisplayedMessage */
export type DisplayedUserMessage = Extract<DisplayedMessage, { type: "user" }>;

type QueueDispatchMode = NonNullable<SendMessageOptions["queueDispatchMode"]>;

export interface QueuedMessage {
  id: string;
  content: string;
  fileParts?: FilePart[];
  /** Structured review data for rich UI display (from muxMetadata) */
  reviews?: ReviewNoteDataForDisplay[];
  /** How the backend will flush this queue (step-level vs turn-level boundary). */
  queueDispatchMode?: QueueDispatchMode;
  /** True when the queued message is a compaction request (/compact) */
  hasCompactionRequest?: boolean;
  /** The queued message was sent from an artifact (Artifacts M5b): shown as such, not editable. */
  artifactInteraction?: ArtifactInteractionMetadata;
  /** Send ids of the queued sends (idempotent sends; see ChatPane's queue edit). */
  sendIds?: string[];
}

/** Keep every snapshot kind here so history scans and edits retain it with its user message. */
export function isSyntheticSnapshotUserMessage(message: MuxMessage): boolean {
  return (
    (message.role === "user" &&
      message.metadata?.synthetic === true &&
      (message.metadata.fileAtMentionSnapshot !== undefined ||
        message.metadata.agentSkillSnapshot !== undefined ||
        message.metadata.mcpPromptSnapshot !== undefined)) ||
    // Plan-review record rows are hidden UI state, not human turns: rolling cut,
    // keep-recent-tail, retry eligibility and goal reconciliation must all skip them through
    // this one predicate instead of mistaking them for a user prompt. Edit truncation skips
    // them too but never cuts them (see getEditTruncateTargetFromMessages): unlike request
    // preludes they are independent durable mutations.
    isPlanReviewRecordMessage(message)
  );
}

// Helper to create a simple text message
export function createMuxMessage(
  id: string,
  role: "user" | "assistant",
  content: string,
  metadata?: MuxMetadata,
  additionalParts?: MuxMessage["parts"]
): MuxMessage {
  const textPart = content
    ? [{ type: "text" as const, text: content, state: "done" as const }]
    : [];
  const parts = [...textPart, ...(additionalParts ?? [])];

  // Validation: User messages must have at least one part with content
  // This prevents empty user messages from being created (defense-in-depth)
  if (role === "user" && parts.length === 0) {
    throw new Error(
      "Cannot create user message with no parts. Empty messages should be rejected upstream."
    );
  }

  return {
    id,
    role,
    metadata,
    parts,
  };
}
