import type { MuxMessage } from "@/common/types/message";
import assert from "@/common/utils/assert";
import { safeStringifyForCounting } from "@/common/utils/tokens/safeStringifyForCounting";
import { renderPluginHookContextBlocks } from "@/common/utils/messages/pluginHookContext";
import { COMPACTION_CHARS_PER_TOKEN } from "@/constants/compaction";

/**
 * Provider-agnostic token estimate for one history row (chars / 4 heuristic).
 * Used for compaction cuts and fits, never for provider payloads.
 */
export function estimateMuxMessageTokens(message: MuxMessage): number {
  assert(message != null, "estimateMuxMessageTokens requires a message");
  // Hook context is metadata in history but text in the request: count it like the provider does.
  const hookContextChars = renderPluginHookContextBlocks(message)?.length ?? 0;
  return Math.ceil(
    (safeStringifyForCounting(message.parts).length + hookContextChars) / COMPACTION_CHARS_PER_TOKEN
  );
}
