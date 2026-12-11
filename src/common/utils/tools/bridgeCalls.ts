/**
 * Bash-only mode: the `xum tool` calls a bash call made, as its nested calls. They have no
 * transcript row; the side log (bridge-calls.jsonl) holds them. Consumers that read the nested
 * calls of code_execution read a bash call's bridged calls in the same shape, joined from the
 * side log at read time. Nothing here may reach a provider request: the chat keeps only what bash
 * printed, so live and replayed requests stay the same bytes.
 */
import type { NestedToolCall } from "@/common/orpc/schemas/message";
import type { BridgeCallRecord } from "@/common/types/stream";
import type { NewContextUiOnlyPayload } from "@/common/types/tools";
import { isPlainObject } from "@/common/utils/isPlainObject";
import {
  getToolOutputUiOnly,
  TOOL_OUTPUT_UI_ONLY_FIELD,
} from "@/common/utils/tools/toolOutputUiOnly";

const BRIDGE_CALL_ID_PREFIX = "xumtool-";

/** A new bridged call's id. */
export function newBridgeCallId(uuid: string): string {
  return `${BRIDGE_CALL_ID_PREFIX}${uuid}`;
}

/** True for the id of a bridged call: no transcript row and no tool-call-end carry it. */
export function isBridgeCallId(toolCallId: string): boolean {
  return toolCallId.startsWith(BRIDGE_CALL_ID_PREFIX);
}

/**
 * The bridged call as a nested call: the input and result the tool's own row would hold. It
 * carries no `failed` flag: its card derives failure from the result, by the rule a flat card
 * uses (isFailedToolOutput). The record's `ok` is the CLI's exit signal, and it is false for an
 * MCP error result too, which a flat card shows as completed; a call that threw, or whose result
 * could not be saved, ends with an `{ error }` result, which both show as failed.
 */
export function bridgeCallAsNestedCall(record: BridgeCallRecord): NestedToolCall {
  const result = record.result;
  return {
    toolCallId: record.callId,
    toolName: record.toolName,
    input: record.input,
    timestamp: record.ts,
    state: result === null ? "input-available" : "output-available",
    ...(result === null ? {} : { output: rowOutput(result) }),
  };
}

/** The side log keeps ui_only apart from the output; a tool row keeps it inside. */
function rowOutput(result: NonNullable<BridgeCallRecord["result"]>): unknown {
  return isPlainObject(result.output) && result.ui_only != null
    ? { ...result.output, [TOOL_OUTPUT_UI_ONLY_FIELD]: result.ui_only }
    : result.output;
}

/**
 * The call whose result a bridged record applies to the chat's derived state (todos, review pins,
 * notifications) when it arrives live: the first record of a call's end. A replayed record applies
 * in transcript order when its rows load instead, a record whose end was seen already would apply
 * twice, and a start has no result yet.
 */
export function liveBridgeCallResult(
  record: BridgeCallRecord,
  replayed: boolean,
  hadResult: boolean
): NestedToolCall | null {
  if (replayed || hadResult || record.result === null) return null;
  return bridgeCallAsNestedCall(record);
}

/** The key of one bash call: its assistant message and its tool call. */
export function bashCallKey(messageId: string, bashToolCallId: string): string {
  return `${messageId}\u0000${bashToolCallId}`;
}

/**
 * A message's parts with each bash call's bridged calls after it, as the tool parts flat mode
 * stores, for readers that scan a turn's tool calls in order (a child's agent_report).
 */
export function partsWithBridgedCalls(
  messageId: string,
  parts: readonly unknown[],
  byBashCall: ReadonlyMap<string, readonly NestedToolCall[]>
): unknown[] {
  return parts.flatMap((part) => [part, ...bridgedToolParts(messageId, part, byBashCall)]);
}

/**
 * The tool parts of the bridged calls a part made. Only a bash call made any: another part's id
 * (or a text part's missing one) keys none.
 */
function bridgedToolParts(
  messageId: string,
  part: unknown,
  byBashCall: ReadonlyMap<string, readonly NestedToolCall[]>
): unknown[] {
  const toolCallId = String((part as { toolCallId?: unknown }).toolCallId);
  const calls = byBashCall.get(bashCallKey(messageId, toolCallId)) ?? [];
  return calls.map((call) => ({ type: "dynamic-tool", ...call }));
}

/** Each bash call's bridged calls as nested calls, keyed by bashCallKey. */
export type BridgedCallsByBashCall = ReadonlyMap<string, readonly NestedToolCall[]>;

export const NO_BRIDGED_CALLS: BridgedCallsByBashCall = new Map();

/** A bash-only turn's `xum tool` calls: the side log, read when a reader needs it. */
export interface TurnBridgedCalls {
  /** The turn's assistant message: its bash calls key their bridged calls. */
  messageId: string;
  read: () => Promise<BridgedCallsByBashCall>;
}

/** The bridged calls a message's tool part made: a bash call's (another part's key finds none). */
export function bridgedCallsOfPart(
  bridged: BridgedCallsByBashCall,
  messageId: string,
  part: { toolCallId: string }
): readonly NestedToolCall[] {
  return bridged.get(bashCallKey(messageId, part.toolCallId)) ?? [];
}

/** Each bash call's bridged calls as nested calls, in side-log order. */
export function bridgeCallsByBashCall(
  records: readonly BridgeCallRecord[]
): BridgedCallsByBashCall {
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

/**
 * Whether a bash result asks for a new context window: its own `xum tool new_context` call
 * succeeded while it ran in the foreground (bash-only). The fact rides in ui_only, which no
 * request sends.
 */
export function bashResultRequestsNewContext(output: unknown): boolean {
  // A persisted row's ui_only without the field asks for nothing.
  return (getToolOutputUiOnly(output)?.new_context ?? NOT_REQUESTED).requested === true;
}

const NOT_REQUESTED: Partial<NewContextUiOnlyPayload> = {};
