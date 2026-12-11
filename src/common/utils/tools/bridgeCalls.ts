/**
 * Bash-only mode: the `xum tool` calls a bash call made, as its nested calls. They have no
 * transcript row; the side log (bridge-calls.jsonl) holds them. Consumers that read the nested
 * calls of code_execution read a bash call's bridged calls in the same shape, joined from the
 * side log at read time. Nothing here may reach a provider request: the chat keeps only what bash
 * printed, so live and replayed requests stay the same bytes.
 */
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import type { BridgeCallRecord } from "@/common/types/stream";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { TOOL_OUTPUT_UI_ONLY_FIELD } from "@/common/utils/tools/toolOutputUiOnly";

/** The bridged call as a nested call: the input and result the tool's own row would hold. */
export function bridgeCallAsNestedCall(record: BridgeCallRecord): NestedToolCall {
  const base = {
    toolCallId: record.callId,
    toolName: record.toolName,
    input: record.input,
    timestamp: record.ts,
  };
  const result = record.result;
  if (result === null) return { ...base, state: "input-available" };
  // The side log keeps ui_only apart from the output; a tool row keeps it inside.
  const output =
    isPlainObject(result.output) && result.ui_only != null
      ? { ...result.output, [TOOL_OUTPUT_UI_ONLY_FIELD]: result.ui_only }
      : result.output;
  return { ...base, state: "output-available", output, ...(result.ok ? {} : { failed: true }) };
}

/** The key of one bash call: its assistant message and its tool call. */
export function bashCallKey(messageId: string, bashToolCallId: string): string {
  return `${messageId}\u0000${bashToolCallId}`;
}

/** Each bash call's bridged calls as nested calls, in side-log order. */
export function bridgeCallsByBashCall(
  records: readonly BridgeCallRecord[]
): ReadonlyMap<string, readonly NestedToolCall[]> {
  const byBashCall = new Map<string, NestedToolCall[]>();
  for (const record of records) {
    const key = bashCallKey(record.messageId, record.parentToolCallId);
    let calls = byBashCall.get(key);
    if (calls === undefined) {
      calls = [];
      byBashCall.set(key, calls);
    }
    calls.push(bridgeCallAsNestedCall(record));
  }
  return byBashCall;
}
