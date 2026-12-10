import type { ModelMessage } from "ai";

import type { MuxMessage, MuxReasoningPart } from "@/common/types/message";

// The persisted replay shape (MuxReasoningPart.providerOptions), also read from SDK
// providerMetadata.
export type ReasoningProviderMetadata = NonNullable<MuxReasoningPart["providerOptions"]>;

type AssistantModelPart = Exclude<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  string
>[number];
/** A reasoning part of an assistant ModelMessage. */
export type ReasoningModelPart = Extract<AssistantModelPart, { type: "reasoning" }>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Persisted Gemini thought-signature namespace -> metadata namespaces it is read from.
// @ai-sdk/google-vertex writes response metadata under both `googleVertex` and
// `vertex` and replays from `googleVertex` first, so one canonical copy is kept.
const GEMINI_THOUGHT_SIGNATURE_SOURCES = [
  ["google", ["google"]],
  ["googleVertex", ["googleVertex", "vertex"]],
] as const;

function geminiThoughtSignatures(
  record: Record<string, unknown>
): Pick<ReasoningProviderMetadata, "google" | "googleVertex"> {
  const signatures: Pick<ReasoningProviderMetadata, "google" | "googleVertex"> = {};
  for (const [namespace, sources] of GEMINI_THOUGHT_SIGNATURE_SOURCES) {
    const thoughtSignature = sources
      .map((source) => nonEmptyString(asRecord(record[source])?.thoughtSignature))
      .find((signature) => signature != null);
    if (thoughtSignature) {
      signatures[namespace] = { thoughtSignature };
    }
  }
  return signatures;
}

/**
 * Runtime-validate reasoning replay data into the persisted providerOptions
 * shape, keeping only recognized string/null fields. History rows are read
 * with unchecked JSON casts, so a corrupt part must degrade to "no replay
 * metadata" rather than forwarding junk the provider would reject (which
 * would brick every subsequent request in the workspace).
 */
export function sanitizeReasoningReplayMetadata(
  value: unknown
): ReasoningProviderMetadata | undefined {
  const record = asRecord(value);
  if (!record) return undefined;

  const options: ReasoningProviderMetadata = {};

  const anthropic = asRecord(record.anthropic);
  const anthropicSignature = nonEmptyString(anthropic?.signature);
  const anthropicRedactedData = nonEmptyString(anthropic?.redactedData);
  if (anthropicSignature) {
    options.anthropic = { signature: anthropicSignature };
  } else if (anthropicRedactedData) {
    // A `redacted_thinking` block: the SDK replays it from redactedData, and only
    // when no signature is present. Dropping it would shift every later block off
    // the prefix it was signed against.
    options.anthropic = { redactedData: anthropicRedactedData };
  }

  Object.assign(options, geminiThoughtSignatures(record));

  for (const provider of ["openai", "xai"] as const) {
    const meta = asRecord(record[provider]);
    if (!meta) continue;
    const itemId = nonEmptyString(meta.itemId);
    const encrypted =
      typeof meta.reasoningEncryptedContent === "string"
        ? meta.reasoningEncryptedContent
        : meta.reasoningEncryptedContent === null
          ? null
          : undefined;
    if (itemId == null && encrypted === undefined) continue;
    options[provider] = {
      ...(itemId != null ? { itemId } : {}),
      ...(encrypted !== undefined ? { reasoningEncryptedContent: encrypted } : {}),
    };
  }

  return Object.keys(options).length > 0 ? options : undefined;
}

/**
 * Extract replay data from stream providerMetadata into the persisted
 * providerOptions shape. Anthropic needs signatures; xAI Responses needs
 * itemId + encrypted content (store=false); OpenAI Responses needs encrypted
 * content (the itemId is persisted for debugging only); Google needs thought
 * signatures. Replay happens via attachReasoningReplayMetadata.
 */
export function reasoningProviderOptionsFromMetadata(
  providerMetadata: ReasoningProviderMetadata | undefined
): ReasoningProviderMetadata | undefined {
  return sanitizeReasoningReplayMetadata(providerMetadata);
}

/**
 * Stream-time accumulation of one reasoning part's replay data (partFold): each namespace of
 * `incoming` merges field by field into `existing`, so a later partial record (an OpenAI
 * reasoning-end's encrypted content after its start's itemId) cannot drop fields an earlier one
 * set. `incoming` is sanitized (sanitizeReasoningReplayMetadata), so each of its keys is a
 * namespace with a record. A part without replay data yet merges into nothing: the result is a
 * copy of `incoming`.
 */
export function mergeReasoningProviderOptions(
  existing: ReasoningProviderMetadata | undefined,
  incoming: ReasoningProviderMetadata
): ReasoningProviderMetadata {
  const merged: Record<string, object | undefined> = { ...existing };
  for (const [namespace, fields] of Object.entries(incoming)) {
    merged[namespace] = { ...merged[namespace], ...fields };
  }
  return merged as ReasoningProviderMetadata;
}

/**
 * Request-only shape read by the AI SDK: convertToModelMessages copies UI-part
 * `providerMetadata` into ModelMessage `providerOptions` and ignores any
 * `providerOptions` field on the input part. Never persisted to history.
 */
type ReasoningPartWithReplayMetadata = MuxReasoningPart & {
  providerMetadata?: ReasoningProviderMetadata;
};

/**
 * Mirror persisted reasoning replay data (`providerOptions`, plus the legacy
 * top-level `signature` field from old histories) into `providerMetadata` so
 * convertToModelMessages passes it through to the provider request. Without
 * this bridge, prior-turn reasoning is silently dropped for every provider.
 * Non-mutating: history objects are reused elsewhere (e.g. debug logging).
 */
export function attachReasoningReplayMetadata(messages: MuxMessage[]): MuxMessage[] {
  // Every row is copied: only assistant rows hold reasoning parts, so the others keep their parts.
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (part.type !== "reasoning") return part;

      // Sanitize both sources: history rows are unchecked JSON casts, so
      // malformed values must be dropped instead of forwarded to the provider.
      // The legacy field is read only when providerOptions has nothing: rows of
      // the oldest builds hold the signature there alone, and the builds that
      // wrote both fields wrote one stream delta's signature to each.
      const legacySignature = nonEmptyString(part.signature);
      const replayMetadata =
        sanitizeReasoningReplayMetadata(part.providerOptions) ??
        (legacySignature ? { anthropic: { signature: legacySignature } } : undefined);
      if (!replayMetadata) return part;

      // A bare itemId is the interrupted-stream shape: reasoning-end never
      // delivered the encrypted content. There is nothing self-contained to
      // replay, and a bare server-side reference (xAI store=false) is
      // unresolvable and would fail every subsequent request; complete parts
      // always carry encrypted content because requests include
      // reasoning.encrypted_content. Drop bare references at replay time only;
      // stream-time accumulation keeps partial metadata so reasoning-end can
      // still complete it.
      for (const provider of ["openai", "xai"] as const) {
        const meta = replayMetadata[provider];
        if (meta && nonEmptyString(meta.reasoningEncryptedContent) == null) {
          delete replayMetadata[provider];
        }
      }
      // OpenAI Responses: never replay by server-side reference. With the SDK's
      // default store=true an itemId becomes `item_reference` and the encrypted
      // blob is ignored; that reference is unresolvable after a route/credential
      // change (gateway<->direct, Codex store=false turns) or eviction, and
      // OpenAI answers 400 "Item with id 'rs_…' not found" on every retry.
      // Encrypted content is self-contained, so send only that. Request-only:
      // the persisted part keeps its itemId. xAI is left as-is (already
      // store=false; its converter behaviour without ids is not established).
      if (replayMetadata.openai?.itemId != null) {
        const { itemId: _omit, ...rest } = replayMetadata.openai;
        replayMetadata.openai = rest;
      }
      if (Object.keys(replayMetadata).length === 0) return part;

      const bridged: ReasoningPartWithReplayMetadata = {
        ...part,
        providerMetadata: replayMetadata,
      };
      return bridged;
    }),
  }));
}

/** True for a reasoning part that replays `namespace` reasoning data. */
function isReasoningReplayOf(
  part: AssistantModelPart,
  namespace: "openai" | "anthropic"
): part is ReasoningModelPart {
  return part.type === "reasoning" && part.providerOptions?.[namespace] != null;
}

/**
 * Remove one provider's rejected reasoning from a request, not persisted history.
 * SDK step messages also carry this namespace. Keep visible text, tools, and
 * other-provider reasoning; drop only assistants this repair leaves without
 * content (Anthropic rejects whitespace-only text blocks).
 * Preserve input identities on no-op so the caller can decline a useless retry.
 * `onlyIf` narrows the strip to some of the namespace's parts (the receipt's point).
 */
export function stripReasoningReplay(
  messages: ModelMessage[],
  namespace: "openai" | "anthropic",
  onlyIf: (part: ReasoningModelPart) => boolean = () => true
): ModelMessage[] {
  let changed = false;
  const stripped: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") {
      stripped.push(message);
      continue;
    }
    const content = message.content.filter(
      (part) => !(isReasoningReplayOf(part, namespace) && onlyIf(part))
    );
    if (content.length === message.content.length) {
      stripped.push(message);
      continue;
    }
    changed = true;
    if (content.some((part) => part.type !== "text" || part.text.trim().length > 0)) {
      stripped.push({ ...message, content });
    }
  }
  return changed ? stripped : messages;
}

/**
 * Find the start index of the trailing contiguous reasoning-part run.
 * Used so encrypted content on reasoning-end can attach to the first delta part.
 */
export function findFirstReasoningPartIndexInTrailingRun(
  parts: ReadonlyArray<{ type?: string } | undefined>
): number {
  let firstReasoningIndex = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type !== "reasoning") break;
    firstReasoningIndex = i;
  }
  return firstReasoningIndex;
}
