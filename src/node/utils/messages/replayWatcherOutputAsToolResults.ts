import type { MuxMessage, MuxToolPart, WatcherWakeOutput } from "@/common/types/message";
import { WATCHER_OUTPUT_TOOL_NAME } from "@/node/services/watchers/watcherWakePrompt";

/**
 * Replay the matched lines of a durable watcher wake as the result of a read_watcher_output
 * call that Xum makes, placed right before the wake row. Request-only: the persisted row and
 * its wake card stay as they are.
 *
 * Why: the model reads output it did not write as a tool result, and a wake that brings the
 * lines needs no tool call of its own to fetch them (one model step less). The lines ride in
 * the wake row's metadata because a reset or compact wake is a follow-up of a boundary, which
 * carries no extra rows. Runs before the agent-envelope neutralizer, which neutralizes the
 * lines like any tool output.
 */
export function replayWatcherOutputAsToolResults(messages: MuxMessage[]): MuxMessage[] {
  if (!messages.some((msg) => readWatcherOutput(msg).length > 0)) return messages;
  return messages.flatMap((msg) => {
    const output = readWatcherOutput(msg);
    if (output.length === 0) return [msg];
    const toolPart: MuxToolPart = {
      type: "dynamic-tool",
      // Provider tool-call IDs allow only [A-Za-z0-9_-] (Anthropic).
      toolCallId: `watcher-output-${msg.id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
      toolName: WATCHER_OUTPUT_TOOL_NAME,
      state: "output-available",
      input: { watchers: output.map((entry) => entry.watcher) },
      output: { runs: output },
    };
    const call: MuxMessage = {
      id: `${msg.id}-watcher-output`,
      role: "assistant",
      parts: [toolPart],
    };
    return [call, msg];
  });
}

/** Persisted metadata is untrusted: a malformed entry is dropped, never sent. */
function readWatcherOutput(msg: MuxMessage): WatcherWakeOutput[] {
  const meta = msg.role === "user" ? msg.metadata?.muxMetadata : undefined;
  if (meta?.type !== "bash-monitor-wake" || !Array.isArray(meta.watcherOutput)) return [];
  return meta.watcherOutput.filter(isWatcherWakeOutput);
}

function isWatcherWakeOutput(entry: unknown): entry is WatcherWakeOutput {
  if (typeof entry !== "object" || entry === null) return false;
  const record = entry as Record<string, unknown>;
  return (
    typeof record.watcher === "string" &&
    typeof record.run === "number" &&
    typeof record.dropped === "number" &&
    Array.isArray(record.lines) &&
    record.lines.every((line) => typeof line === "string")
  );
}
