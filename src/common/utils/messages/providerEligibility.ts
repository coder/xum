import type { MuxMessage } from "@/common/types/message";

export function hasProviderReplayableContent(
  message: MuxMessage,
  options: { preserveReasoningOnly?: boolean } = {}
): boolean {
  if (message.metadata?.contextBudgetRejected) return false;
  if (message.role === "system") {
    return true;
  }

  if (message.role === "user") {
    return message.parts.some((part) =>
      part.type === "text" ? part.text.trim().length > 0 : true
    );
  }

  if (message.role !== "assistant") {
    return false;
  }

  if (message.parts.length === 0) {
    return false;
  }

  if (message.parts.some(isSentAssistantContent)) {
    return true;
  }

  return options.preserveReasoningOnly === true
    ? message.parts.some((part) => part.type === "reasoning")
    : false;
}

/** Whether an assistant part goes out as content of its own (reasoning only rides along). */
function isSentAssistantContent(part: MuxMessage["parts"][number]): boolean {
  if (part.type === "text") {
    return part.text.trim().length > 0;
  }

  if (part.type === "reasoning") {
    return false;
  }

  // A call left running (a Stop while it ran) goes out with an "interrupted" result
  // (answerInterruptedToolCalls); a part no request can answer is dropped, so it must not make
  // an empty assistant turn replayable.
  if (part.type === "dynamic-tool") {
    return part.state === "output-available" || part.state === "input-available";
  }

  return true;
}
