import type { AssistantModelMessage, ModelMessage, ToolModelMessage, ToolResultPart } from "ai";
import { sanitizeUnknownForProviderOutput } from "@/common/utils/providerOutputSanitization";
import {
  TOOL_PAYLOAD_DEPTH_REJECTION,
  valueExceedsDepth,
} from "@/common/utils/tools/toolPayloadDepth";
import { getToolOutputUiOnly, stripToolOutputUiOnly } from "@/common/utils/tools/toolOutputUiOnly";
import { stripWorkflowRunRecordForModel } from "@/common/utils/workflowRunMessages";

type ToolResultOutput = ToolResultPart["output"];

/**
 * Same sanitizer as applyToolOutputRedaction, on the same input: the tool's output value. The
 * rebuild sanitizes the raw output and the SDK wraps it afterwards, so unwrap { type, value }
 * here before sanitizing (the sanitizer's depth limit counts the wrapper otherwise). An MCP
 * result is sanitized after its conversion on both paths (prepareMcpReplay calls this).
 */
export function sanitizeToolResultOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("value" in output)) {
    return output;
  }
  // The sanitizer has no depth cap (#8309), but every read of the row replaces a payload past
  // MAX_TOOL_PAYLOAD_JSON_DEPTH with the rejection text (boundToolPayloadDepth), and the row
  // keeps that text (persistableToolOutput). The in-turn step sends it too, so the next turn
  // repeats the step's bytes.
  if (valueExceedsDepth(output.value)) {
    return { type: "text", value: TOOL_PAYLOAD_DEPTH_REJECTION };
  }
  const value = sanitizeUnknownForProviderOutput(output.value);
  return value === output.value ? output : { ...output, value };
}

/**
 * A tool result's model output as an in-turn step sends it: without the workflow run record and
 * `ui_only`, sanitized. Also what `xum tool` prints for a bridged call.
 */
export function modelFacingToolOutput(toolName: string, output: unknown): unknown {
  const withoutRunRecord = stripWorkflowRunRecordForModel(toolName, output);
  return sanitizeToolResultOutput(
    getToolOutputUiOnly(withoutRunRecord) === undefined
      ? withoutRunRecord
      : stripToolOutputUiOnly(withoutRunRecord)
  );
}

function stripToolResultPart<P extends { type: string }>(part: P, onChange: () => void): P {
  if (part.type !== "tool-result") {
    return part;
  }
  const toolResult = part as P & ToolResultPart;
  const strippedOutput = modelFacingToolOutput(toolResult.toolName, toolResult.output);
  if (strippedOutput === toolResult.output) {
    return part;
  }
  onChange();
  return { ...part, output: strippedOutput as ToolResultOutput };
}

/**
 * Request-only rewrite for *internal* streamText steps.
 *
 * applyToolOutputRedaction strips workflow run records and `ui_only` fields and redacts
 * binary-like strings when building a request from persisted history, but within a single
 * streamText turn the SDK feeds tool results straight back into the next step. Without this,
 * the model step immediately after a workflow_run/workflow_resume call still sees the full run
 * record (script source + event log) this redaction exists to keep out of context, and the
 * next request replays a different prefix than the model saw, which invalidates thinking blocks
 * that are bound to it and the prompt cache from that tool result on.
 *
 * Returns the original array when nothing changed so prepareStep can skip the rewrite.
 */
export function stripWorkflowRunRecordsFromModelMessages(messages: ModelMessage[]): ModelMessage[] {
  let didChange = false;

  const result = messages.map((message): ModelMessage => {
    let changedMessage = false;
    const onChange = () => {
      didChange = true;
      changedMessage = true;
    };

    // Tool results normally arrive in `tool` messages; assistant content can also carry
    // tool-result parts after some transforms, so handle both.
    if (message.role === "tool") {
      const newContent: ToolModelMessage["content"] = message.content.map((part) =>
        stripToolResultPart(part, onChange)
      );
      return changedMessage ? { ...message, content: newContent } : message;
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const newContent: Exclude<AssistantModelMessage["content"], string> = message.content.map(
        (part) => stripToolResultPart(part, onChange)
      );
      return changedMessage ? { ...message, content: newContent } : message;
    }
    return message;
  });

  return didChange ? result : messages;
}
