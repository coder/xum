import type { Tool, ToolSet } from "ai";

import type { MuxMessage, MuxToolPart } from "@/common/types/message";
import { log } from "@/node/services/log";
import { mcpToModelOutput } from "@/node/services/mcpClient";
import { sanitizeToolResultOutput } from "@/node/utils/messages/stripWorkflowRunRecordsFromModelMessages";
import { replaceProviderUnreadyMcpMedia } from "@/node/utils/messages/toolResultAttachments";

type ModelOutput = ReturnType<NonNullable<Tool["toModelOutput"]>>;

/** Request-only envelope around one persisted call's result (see prepareMcpReplay). */
interface ReplayEnvelope {
  readonly replay: () => ModelOutput;
}

/** convertToModelMessages' own conversion for a tool without `toModelOutput`. */
function defaultModelOutput(output: unknown): ModelOutput {
  return typeof output === "string"
    ? { type: "text", value: output }
    : // A missing output (corrupted row) sends JSON null, as the SDK's own conversion does.
      { type: "json", value: (output ?? null) as never };
}

/**
 * The MCP conversion for one persisted call. Persisted output is unvalidated (`z.unknown()`):
 * a malformed result that mcpToModelOutput cannot read falls back to the default JSON form,
 * so one bad history line cannot fail every later request.
 */
function replayMcpModelOutput(output: unknown): ModelOutput {
  if (output === undefined) return defaultModelOutput(output);
  try {
    return mcpToModelOutput({ output: replaceProviderUnreadyMcpMedia(output) });
  } catch (error) {
    log.warn("[MCP] Persisted tool result is not readable as MCP content; replaying as JSON", {
      error,
    });
    return defaultModelOutput(output);
  }
}

/**
 * The replay tool for one request: it converts exactly the outputs in `envelopes`, and every
 * other call of its name as convertToModelMessages would without it. convertToModelMessages
 * reads nothing of a tool but `toModelOutput`, so the tool is that function alone.
 */
function createReplayTool(envelopes: WeakSet<ReplayEnvelope>): Tool {
  // WeakSet.has is false for every value the set does not hold, primitives included.
  const isEnvelope = (output: unknown): output is ReplayEnvelope =>
    envelopes.has(output as ReplayEnvelope);
  const replayTool: Pick<Tool, "toModelOutput"> = {
    toModelOutput: ({ output }) =>
      isEnvelope(output) ? output.replay() : defaultModelOutput(output),
  };
  // No input schema: convertToModelMessages never reads one (see above).
  return replayTool as Tool;
}

/**
 * The in-turn conversion of one persisted part, or undefined for the SDK's default. Any part may
 * come: only an answered call carries `errorText`, and only a tool part `mcpServer`, so every
 * other part reads undefined for both. An unanswered MCP call (a Stop while it ran) gets an
 * envelope that no request reads: the request answers the call as interrupted
 * (answerInterruptedToolCalls), and the SDK sends that error text, not the output.
 */
function inTurnReplay(
  part: Partial<MuxToolPart & { state: "output-available" }>
): ReplayEnvelope | undefined {
  const { errorText, output } = part;
  if (errorText != null) {
    // A native server tool's error went out as error-json (the provider reads its errorCode
    // back from the JSON text: anthropicServerToolReplay); a thrown tool's step sent its error
    // text, whatever the tool (MCP ones included).
    const type = part.providerExecuted === true ? "error-json" : "error-text";
    return { replay: () => ({ type, value: errorText }) };
  }
  // Sanitized after the conversion, as in-turn steps do (stripWorkflowRunRecordsFromModelMessages):
  // applyToolOutputRedaction leaves an MCP output raw, or a binary-like string inside it would be
  // redacted before mcpToModelOutput reads it and the bytes would differ.
  if (part.mcpServer != null) {
    return { replay: () => sanitizeToolResultOutput(replayMcpModelOutput(output)) as ModelOutput };
  }
  return undefined;
}

/**
 * Request build: convert MCP and thrown-tool results the way their in-turn step did. Every MCP
 * tool converts its result with mcpToModelOutput in-turn (mcpClient), but persisted history
 * keeps the raw result, and convertToModelMessages without a tool JSON-encodes it. That rewrote
 * the tool_result bytes at the next turn: the prompt cache missed from there, and Anthropic
 * rejected every later thinking block of the turn.
 *
 * A persisted MCP call carries `mcpServer` (the display snapshot every MCP tool wrapper
 * publishes). A call whose tool threw carries `errorText`: its step sent the SDK's error-text
 * output (Anthropic: is_error true), not the persisted { success: false, error } JSON, for MCP
 * and other tools alike. The mark is the identity of each such part's envelope object, not its
 * name, call ID or a field: history can hold an ordinary call under the same name, a reused call
 * ID, or an output with any field, and those keep the JSON form. Returns the messages to convert
 * and the tools to pass to convertToModelMessages.
 */
export function prepareMcpReplay<M extends MuxMessage>(
  messages: readonly M[]
): { messages: M[]; tools: ToolSet } {
  const envelopes = new WeakSet<ReplayEnvelope>();
  const replayTool = createReplayTool(envelopes);
  const tools: ToolSet = {};
  // Every row and part is copied or kept as is: inTurnReplay marks only the parts it converts.
  const marked = messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      const output = inTurnReplay(part as Partial<MuxToolPart & { state: "output-available" }>);
      if (output === undefined) return part;
      // inTurnReplay converts tool parts only (see there).
      const call = part as MuxToolPart;
      tools[call.toolName] = replayTool;
      envelopes.add(output);
      return { ...call, output };
    }),
  }));
  return { messages: marked, tools };
}
