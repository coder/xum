import { describe, expect, spyOn, test } from "bun:test";

import type { CompletedMessagePart } from "@/common/types/stream";
import { log } from "@/node/services/log";

import type { WorkspaceId } from "@/node/services/turnEngine/types";

import { buildStreamStartEvent, shouldReplayPartAfter } from "./TurnEvents";

const WORKSPACE_ID = "event-helpers-ws" as WorkspaceId;

describe("buildStreamStartEvent", () => {
  const stream = {
    messageId: "msg-1",
    model: "anthropic:claude-sonnet-4-5",
    metadataModel: "anthropic:claude-sonnet-4-5",
    startTime: 100,
  };

  test("a bare stream carries only the required fields", () => {
    expect(buildStreamStartEvent(WORKSPACE_ID, stream, 3, undefined)).toStrictEqual({
      type: "stream-start",
      workspaceId: WORKSPACE_ID,
      messageId: "msg-1",
      model: "anthropic:claude-sonnet-4-5",
      metadataModel: "anthropic:claude-sonnet-4-5",
      historySequence: 3,
      startTime: 100,
    });
  });

  test("carries the replay flag, thinking level and turn metadata when present", () => {
    const event = buildStreamStartEvent(
      WORKSPACE_ID,
      {
        ...stream,
        thinkingLevel: "high",
        initialMetadata: {
          agentId: "exec",
          mode: "plan",
          routeProvider: "openrouter",
          acpPromptId: "acp-1",
          muxMetadata: { type: "normal" },
        },
      },
      3,
      true
    );
    expect(event).toMatchObject({
      replay: true,
      thinkingLevel: "high",
      agentId: "exec",
      mode: "plan",
      routeProvider: "openrouter",
      acpPromptId: "acp-1",
      muxMetadata: { type: "normal" },
    });
  });

  test("drops a mode the stats schema does not accept", () => {
    const event = buildStreamStartEvent(
      WORKSPACE_ID,
      { ...stream, initialMetadata: { mode: "compact" } },
      3,
      false
    );
    expect(event).not.toHaveProperty("mode");
    expect(event).not.toHaveProperty("replay");
  });
});

type ToolPart = Extract<CompletedMessagePart, { type: "dynamic-tool" }>;
interface ToolPartExtras {
  timestamp?: number;
  executionStartedAt?: number;
  workflowRun?: ToolPart["workflowRun"];
}

function toolPart(extras: ToolPartExtras = {}): ToolPart {
  const base = { type: "dynamic-tool", toolCallId: "call-1", toolName: "bash", input: {} } as const;
  return { ...base, state: "input-available", timestamp: 10, ...extras };
}

function completedToolPart(extras: ToolPartExtras = {}): ToolPart {
  const base = { type: "dynamic-tool", toolCallId: "call-1", toolName: "bash", input: {} } as const;
  return { ...base, state: "output-available", output: {}, timestamp: 10, ...extras };
}

describe("shouldReplayPartAfter", () => {
  const CURSOR = 50;
  const replays = (part: CompletedMessagePart, completions: Array<[string, number]> = []) =>
    shouldReplayPartAfter(
      part,
      CURSOR,
      { messageId: "msg-1", toolCompletionTimestamps: new Map(completions) },
      WORKSPACE_ID
    );
  test("replays parts after the cursor and parts without a timestamp", () => {
    expect(replays({ type: "text", text: "a", timestamp: 51 })).toBe(true);
    expect(replays({ type: "text", text: "a" })).toBe(true);
    expect(replays({ type: "text", text: "a", timestamp: 50 })).toBe(false);
    expect(replays(toolPart({ timestamp: 50 }))).toBe(false);
  });

  test("replays an older tool part whose attachment or execute start is newer", () => {
    expect(replays(toolPart({ workflowRun: { runId: "wfr_1", timestamp: 51 } }))).toBe(true);
    expect(replays(toolPart({ workflowRun: { runId: "wfr_1", timestamp: 50 } }))).toBe(false);
    expect(replays(toolPart({ executionStartedAt: 51 }))).toBe(true);
    expect(replays(toolPart({ executionStartedAt: 50 }))).toBe(false);
  });

  test("an output-available tool part replays by its completion time", () => {
    const done = completedToolPart({ executionStartedAt: 60 });
    expect(replays(done, [["call-1", 51]])).toBe(true);
    // The completion decides, even though execute() started after the cursor.
    expect(replays(done, [["call-1", 50]])).toBe(false);
  });

  test("drops an output-available tool part without a completion time, with a warning", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      expect(replays(completedToolPart())).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
