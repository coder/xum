import { describe, expect, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import { StreamingMessageAggregator } from "./StreamingMessageAggregator";

/**
 * Programmatic tool calling is removed, but saved histories keep its code_execution calls in
 * every shape an older build wrote: streamed nestedCalls, compact kernel toolCalls records,
 * malformed records, and a call the stream never finished.
 */
const OLD_CALLS = [
  {
    type: "dynamic-tool" as const,
    toolCallId: "streamed",
    toolName: "code_execution",
    state: "output-available" as const,
    input: { code: "return await xum.file_read({ path: 'a.txt' });" },
    output: { success: true, result: "a", toolCalls: [], consoleOutput: [], duration_ms: 4 },
    nestedCalls: [
      {
        toolCallId: "streamed-nested",
        toolName: "file_read",
        input: { path: "a.txt" },
        output: { success: true, content: "a" },
        state: "output-available" as const,
      },
    ],
  },
  {
    type: "dynamic-tool" as const,
    toolCallId: "compact",
    toolName: "code_execution",
    state: "output-available" as const,
    input: { code: "await xum.bash({ script: 'false' });" },
    output: {
      success: false,
      error: "bash failed",
      toolCalls: [
        { toolName: "bash", args: { script: "false" }, ok: false, bytes: 0, duration_ms: 1 },
        { toolName: "task_send_message", args: { task_id: "t1" }, ok: true, duration_ms: 1 },
        null,
        "not a record",
        { toolName: 7 },
      ],
    },
  },
  {
    type: "dynamic-tool" as const,
    toolCallId: "malformed",
    toolName: "code_execution",
    state: "output-available" as const,
    input: { code: "return 1;" },
    output: { success: true, toolCalls: "not an array" },
  },
  {
    type: "dynamic-tool" as const,
    toolCallId: "unfinished",
    toolName: "code_execution",
    state: "input-available" as const,
    input: { code: "while (true) {}" },
  },
];

describe("old code_execution history rows", () => {
  test("load into one tool row per call with the saved code, result and status", () => {
    const aggregator = new StreamingMessageAggregator("2026-12-01T00:00:00.000Z");
    aggregator.loadHistoricalMessages(
      [
        createMuxMessage("u1", "user", "Run it", { historySequence: 1, timestamp: 1 }),
        // partial: the stream stopped before the last call finished.
        createMuxMessage(
          "a1",
          "assistant",
          "",
          { historySequence: 2, timestamp: 2, partial: true },
          OLD_CALLS
        ),
      ],
      false
    );

    const rows = aggregator.getDisplayedMessages().filter((row) => row.type === "tool");
    expect(
      rows.map((row) => ({
        toolCallId: row.toolCallId,
        toolName: row.toolName,
        args: row.args,
        result: row.result,
        status: row.status,
      }))
    ).toEqual([
      {
        toolCallId: "streamed",
        toolName: "code_execution",
        args: OLD_CALLS[0].input,
        result: OLD_CALLS[0].output,
        status: "completed",
      },
      {
        toolCallId: "compact",
        toolName: "code_execution",
        args: OLD_CALLS[1].input,
        result: OLD_CALLS[1].output,
        status: "failed",
      },
      {
        toolCallId: "malformed",
        toolName: "code_execution",
        args: OLD_CALLS[2].input,
        result: OLD_CALLS[2].output,
        status: "completed",
      },
      {
        toolCallId: "unfinished",
        toolName: "code_execution",
        args: OLD_CALLS[3].input,
        result: undefined,
        status: "interrupted",
      },
    ]);
  });
});
