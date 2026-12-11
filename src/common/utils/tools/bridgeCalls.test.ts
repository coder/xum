import { describe, expect, it } from "bun:test";
import type { BridgeCallRecord } from "@/common/types/stream";
import { bashCallKey, bridgeCallAsNestedCall, bridgeCallsByBashCall } from "./bridgeCalls";

function record(overrides: Partial<BridgeCallRecord>): BridgeCallRecord {
  return {
    callId: "xumtool-1",
    messageId: "msg-1",
    parentToolCallId: "bash-1",
    toolName: "todo_write",
    input: { todos: [] },
    ts: 10,
    processId: null,
    work: null,
    result: null,
    ...overrides,
  };
}

describe("bridgeCallAsNestedCall", () => {
  it("is pending until the call ends", () => {
    expect(bridgeCallAsNestedCall(record({}))).toEqual({
      toolCallId: "xumtool-1",
      toolName: "todo_write",
      input: { todos: [] },
      timestamp: 10,
      state: "input-available",
    });
  });

  it("puts ui_only back into the output, as the tool's own row keeps it", () => {
    const ended = bridgeCallAsNestedCall(
      record({
        toolName: "ask_user_question",
        result: {
          output: { success: true },
          ui_only: { ask_user_question: { answerDelivery: "message" } },
          ok: true,
          ts: 12,
        },
      })
    );
    expect(ended).toMatchObject({
      state: "output-available",
      output: { success: true, ui_only: { ask_user_question: { answerDelivery: "message" } } },
    });
    expect(ended.failed).toBeUndefined();
  });

  it("marks a failed call", () => {
    const failed = bridgeCallAsNestedCall(
      record({ result: { output: { error: "boom" }, ui_only: null, ok: false, ts: 12 } })
    );
    expect(failed).toMatchObject({ output: { error: "boom" }, failed: true });
  });
});

describe("bridgeCallsByBashCall", () => {
  it("groups calls by the bash call that made them, in log order", () => {
    const grouped = bridgeCallsByBashCall([
      record({ callId: "a" }),
      record({ callId: "b", parentToolCallId: "bash-2" }),
      record({ callId: "c" }),
      record({ callId: "d", messageId: "msg-2" }),
    ]);
    const ids = (key: string) => grouped.get(key)?.map((call) => call.toolCallId);
    expect(ids(bashCallKey("msg-1", "bash-1"))).toEqual(["a", "c"]);
    expect(ids(bashCallKey("msg-1", "bash-2"))).toEqual(["b"]);
    expect(ids(bashCallKey("msg-2", "bash-1"))).toEqual(["d"]);
  });
});
