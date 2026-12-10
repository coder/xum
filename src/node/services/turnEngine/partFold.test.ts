import { describe, expect, test } from "bun:test";

import type { CompletedMessagePart } from "@/common/types/stream";
import type { ReasoningProviderMetadata } from "@/node/utils/messages/reasoningProviderOptions";

import { partFold, type FoldablePart, type FoldIntent, type FoldStep } from "./partFold";

const WORKSPACE_ID = "ws-1";
const MESSAGE_ID = "msg-1";
const MODEL = "anthropic:claude-test";

/**
 * In-memory stand-in for StreamManager.applyStep: it applies only the intents
 * that change the fold's view (parts, reasoning block, timestamp cursor), so a
 * sequence of parts can be replayed with no disk and no provider.
 */
interface ReplayState {
  parts: CompletedMessagePart[];
  block: { lastPart?: CompletedMessagePart } | undefined;
  lastPartTimestamp: number;
  toolCalls: Map<string, unknown>;
  anthropicMessagesWire: boolean;
  currentStepStartIndex: number;
}

function applyToState(state: ReplayState, step: FoldStep): void {
  state.lastPartTimestamp = step.lastPartTimestamp;
  for (const intent of step.intents) {
    if (intent._tag === "OpenReasoningBlock") {
      state.block = {};
    } else if (intent._tag === "StartStep") {
      state.currentStepStartIndex = state.parts.length;
    } else if (intent._tag === "Append") {
      state.parts.push(intent.part);
      if (intent.trackInBlock && state.block) state.block.lastPart = intent.part;
    } else if (intent._tag === "UpdateReasoningPart") {
      const target = state.parts[intent.index];
      if (target?.type !== "reasoning") throw new Error("update of a non-reasoning part");
      target.providerOptions = intent.providerOptions;
      if (intent.trackInBlock && state.block) state.block.lastPart = target;
    } else if (intent._tag === "RecordToolCall") {
      state.toolCalls.set(intent.toolCallId, intent.input);
    }
  }
}

/** Folds each [part, now] in order; returns every step and the final state. */
function replay(
  sequence: Array<[FoldablePart, number]>,
  initial: Partial<ReplayState> = {}
): { steps: FoldStep[]; state: ReplayState } {
  const state: ReplayState = {
    parts: [],
    block: undefined,
    lastPartTimestamp: 0,
    toolCalls: new Map(),
    anthropicMessagesWire: false,
    currentStepStartIndex: 0,
    ...initial,
  };
  const steps = sequence.map(([part, now]) => {
    const before = JSON.stringify(state);
    const step = partFold(
      {
        workspaceId: WORKSPACE_ID,
        messageId: MESSAGE_ID,
        parts: state.parts,
        currentReasoningBlock: state.block,
        lastPartTimestamp: state.lastPartTimestamp,
        model: MODEL,
        anthropicMessagesWire: state.anthropicMessagesWire,
        currentStepStartIndex: state.currentStepStartIndex,
        toolCalls: state.toolCalls,
      },
      part,
      now
    );
    // partFold must not mutate what it reads.
    expect(JSON.stringify(state)).toBe(before);
    applyToState(state, step);
    return step;
  });
  return { steps, state };
}

const tags = (step: FoldStep) => step.intents.map((intent: FoldIntent) => intent._tag);

const reasoningStart = (providerMetadata?: ReasoningProviderMetadata): FoldablePart => ({
  type: "reasoning-start",
  providerMetadata,
});
const reasoningDelta = (
  text: string,
  providerMetadata?: ReasoningProviderMetadata
): FoldablePart => ({ type: "reasoning-delta", text, providerMetadata });
const reasoningEnd = (providerMetadata?: ReasoningProviderMetadata): FoldablePart => ({
  type: "reasoning-end",
  providerMetadata,
});

describe("partFold", () => {
  test("start-step starts a step and stamps nothing", () => {
    const { steps } = replay([[{ type: "start-step" }, 500]], { lastPartTimestamp: 7 });
    expect(steps).toEqual([{ intents: [{ _tag: "StartStep" }], lastPartTimestamp: 7 }]);
  });

  test("text deltas append one part each, read from text, delta or textDelta", () => {
    const { steps, state } = replay([
      [{ type: "text-delta", text: "Hel" }, 100],
      [{ type: "text-delta", delta: "lo" }, 100],
      [{ type: "text-delta", textDelta: " wor" }, 120],
      // A non-string `text` falls through to the next key.
      [{ type: "text-delta", text: 5, delta: "ld" }, 130],
    ]);
    expect(steps.map(tags)).toEqual([["Append"], ["Append"], ["Append"], ["Append"]]);
    expect(
      steps.every((step) => step.intents.every((i) => i._tag !== "Append" || !i.trackInBlock))
    ).toBe(true);
    expect(state.parts).toEqual([
      { type: "text", text: "Hel", timestamp: 100 },
      { type: "text", text: "lo", timestamp: 101 },
      { type: "text", text: " wor", timestamp: 120 },
      { type: "text", text: "ld", timestamp: 130 },
    ]);
  });

  test("a text delta without string text is dropped and reported for the debug log", () => {
    const { steps, state } = replay(
      [
        [{ type: "text-delta", text: 42 }, 100],
        [{ type: "text-delta", text: "" }, 100],
        // No payload key at all: dropped without a report.
        [{ type: "text-delta", id: "t1" }, 100],
      ],
      { lastPartTimestamp: 9 }
    );
    expect(steps).toEqual([
      {
        intents: [],
        lastPartTimestamp: 9,
        ignoredTextDelta: {
          textType: "number",
          deltaType: "undefined",
          textDeltaType: "undefined",
        },
      },
      {
        intents: [],
        lastPartTimestamp: 9,
        ignoredTextDelta: {
          textType: "string",
          deltaType: "undefined",
          textDeltaType: "undefined",
        },
      },
      { intents: [], lastPartTimestamp: 9 },
    ]);
    expect(state.parts).toEqual([]);
  });

  test("redacted_thinking at reasoning-start is its own part, never merged", () => {
    const redacted = { anthropic: { redactedData: "opaque" } };
    const { steps, state } = replay([
      [reasoningStart(), 10],
      [reasoningDelta("thinking"), 11],
      [reasoningEnd(), 12],
      [reasoningStart(redacted), 13],
    ]);
    expect(tags(steps[3])).toEqual(["OpenReasoningBlock", "Append"]);
    expect(state.parts).toEqual([
      { type: "reasoning", text: "thinking", timestamp: 11, providerOptions: undefined },
      { type: "reasoning", text: "", timestamp: 13, providerOptions: redacted },
    ]);
    expect(state.block?.lastPart).toBe(state.parts[1]);
  });

  test("start options merge into a trailing reasoning part instead of opening a new one", () => {
    const { steps, state } = replay([
      [reasoningDelta("a", { openai: { itemId: "rs_1" } }), 10],
      [reasoningStart({ openai: { reasoningEncryptedContent: "enc" } }), 11],
    ]);
    expect(steps[1]).toEqual({
      intents: [
        { _tag: "OpenReasoningBlock" },
        {
          _tag: "UpdateReasoningPart",
          index: 0,
          providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
          trackInBlock: true,
        },
        { _tag: "SchedulePartialWrite" },
      ],
      lastPartTimestamp: 10,
    });
    expect(state.parts).toHaveLength(1);
    expect(state.block?.lastPart).toBe(state.parts[0]);
  });

  test("start options open an empty reasoning part when the last part is not reasoning", () => {
    const options = { openai: { itemId: "rs_1" } };
    const { steps, state } = replay([
      [{ type: "text-delta", text: "answer" }, 10],
      [reasoningStart(options), 10],
      // Without options the block opens with no part.
      [reasoningStart(), 10],
    ]);
    expect(steps.slice(1).map(tags)).toEqual([
      ["OpenReasoningBlock", "Append"],
      ["OpenReasoningBlock"],
    ]);
    expect(state.parts[1]).toEqual({
      type: "reasoning",
      text: "",
      timestamp: 11,
      providerOptions: options,
    });
    expect(state.block).toEqual({});
  });

  test("a signature-only delta attaches to the block's last part and emits the signature", () => {
    const { steps, state } = replay([
      [reasoningStart(), 10],
      [reasoningDelta("thinking"), 10],
      [reasoningDelta("", { anthropic: { signature: "sig" } }), 10],
    ]);
    expect(steps[2]).toEqual({
      intents: [
        {
          _tag: "UpdateReasoningPart",
          index: 0,
          providerOptions: { anthropic: { signature: "sig" } },
          trackInBlock: false,
        },
        {
          _tag: "Emit",
          event: {
            type: "reasoning-delta",
            workspaceId: WORKSPACE_ID,
            messageId: MESSAGE_ID,
            delta: "",
            tokens: 0,
            timestamp: 11,
            signature: "sig",
          },
        },
        { _tag: "SchedulePartialWrite" },
      ],
      lastPartTimestamp: 11,
    });
    expect(state.parts).toEqual([
      {
        type: "reasoning",
        text: "thinking",
        timestamp: 10,
        providerOptions: { anthropic: { signature: "sig" } },
      },
    ]);
  });

  test("a signature for a block with no part yet opens its own part and keeps the earlier signature", () => {
    const { steps, state } = replay([
      [reasoningStart(), 10],
      [reasoningDelta("first"), 10],
      [reasoningDelta("", { anthropic: { signature: "sig1" } }), 10],
      [reasoningEnd(), 10],
      // Empty thinking block: only a signature arrives.
      [reasoningStart(), 10],
      [reasoningDelta("", { anthropic: { signature: "sig2" } }), 10],
    ]);
    expect(tags(steps[5])).toEqual(["Append"]);
    expect(
      state.parts.map((part) =>
        part.type === "reasoning" ? part.providerOptions?.anthropic?.signature : null
      )
    ).toEqual(["sig1", "sig2"]);
    expect(state.parts[1]).toEqual({
      type: "reasoning",
      text: "",
      timestamp: 12,
      providerOptions: { anthropic: { signature: "sig2" } },
    });
    expect(state.block?.lastPart).toBe(state.parts[1]);
  });

  test("without a reasoning-start, a signature attaches to the trailing reasoning part", () => {
    const { steps, state } = replay([
      [reasoningDelta("thinking"), 10],
      [reasoningDelta("", { anthropic: { signature: "sig" } }), 10],
    ]);
    expect(tags(steps[1])).toEqual(["UpdateReasoningPart", "Emit", "SchedulePartialWrite"]);
    expect(state.parts).toHaveLength(1);
  });

  test("an itemId-only delta updates the trailing reasoning part without a signature event", () => {
    const { steps, state } = replay([
      [reasoningDelta("thinking"), 10],
      [reasoningDelta("", { openai: { itemId: "rs_1" } }), 10],
    ]);
    expect(steps[1]).toEqual({
      intents: [
        {
          _tag: "UpdateReasoningPart",
          index: 0,
          providerOptions: { openai: { itemId: "rs_1" } },
          trackInBlock: false,
        },
        { _tag: "SchedulePartialWrite" },
      ],
      lastPartTimestamp: 10,
    });
    expect(state.parts).toHaveLength(1);
  });

  test("metadata-only deltas without a signature are dropped when no reasoning part trails", () => {
    const { steps, state } = replay([
      [{ type: "text-delta", text: "answer" }, 10],
      [reasoningDelta("", { openai: { itemId: "rs_1" } }), 10],
    ]);
    expect(steps[1]).toEqual({ intents: [], lastPartTimestamp: 10 });
    expect(state.parts).toHaveLength(1);
  });

  test("reasoning-end attaches its options to the first part of the trailing reasoning run", () => {
    const endOptions = { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } };
    const { steps, state } = replay([
      [reasoningDelta("old"), 10],
      [{ type: "text-delta", text: "answer" }, 10],
      [reasoningDelta("a"), 10],
      [reasoningDelta("b"), 10],
      [reasoningEnd(endOptions), 10],
    ]);
    expect(steps[4]).toEqual({
      intents: [
        {
          _tag: "UpdateReasoningPart",
          index: 2,
          providerOptions: endOptions,
          trackInBlock: false,
        },
        { _tag: "SchedulePartialWrite" },
        {
          _tag: "Emit",
          event: { type: "reasoning-end", workspaceId: WORKSPACE_ID, messageId: MESSAGE_ID },
        },
        { _tag: "CheckSoftCancel" },
      ],
      lastPartTimestamp: 13,
    });
    expect(
      state.parts.map((part) => (part.type === "reasoning" ? part.providerOptions : null))
    ).toEqual([undefined, null, endOptions, undefined]);
  });

  test("reasoning-end with no trailing reasoning only ends the block", () => {
    const { steps } = replay([
      [{ type: "text-delta", text: "answer" }, 10],
      [reasoningEnd({ openai: { itemId: "rs_1" } }), 10],
    ]);
    expect(tags(steps[1])).toEqual(["Emit", "CheckSoftCancel"]);
  });

  test("part timestamps stay strictly increasing when the clock stalls or goes back", () => {
    const { steps, state } = replay(
      [
        [{ type: "text-delta", text: "a" }, 50],
        [reasoningStart({ openai: { itemId: "rs_1" } }), 50],
        [reasoningDelta("b"), 40],
        [reasoningDelta("", { anthropic: { signature: "sig" } }), 50],
        [{ type: "text-delta", text: "c" }, 50],
      ],
      { lastPartTimestamp: 50 }
    );
    const emitted = steps[3].intents.find((intent) => intent._tag === "Emit");
    expect(
      emitted?._tag === "Emit" && emitted.event.type === "reasoning-delta"
        ? emitted.event.timestamp
        : null
    ).toBe(54);
    expect(state.parts.map((part) => part.timestamp)).toEqual([51, 52, 53, 55]);
    expect(state.lastPartTimestamp).toBe(55);
  });

  describe("tool parts", () => {
    const toolCall = (toolName: string, extra: Record<string, unknown> = {}): FoldablePart => ({
      type: "tool-call",
      toolCallId: "call-1",
      toolName,
      input: { script: "ls" },
      ...extra,
    });

    test("a tool call is tracked, logged, appended without a partial write, then completed by its result", () => {
      const { steps, state } = replay([
        [toolCall("bash"), 100],
        [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            // Encrypted web-search content never reaches the stored output.
            output: [{ url: "https://example.com", encryptedContent: "secret" }],
          },
          200,
        ],
      ]);
      expect(steps[0]).toEqual({
        intents: [
          {
            _tag: "RecordToolCall",
            toolCallId: "call-1",
            toolName: "bash",
            input: { script: "ls" },
            anthropicServerTool: false,
          },
          { _tag: "LogToolCall", toolName: "bash", input: { script: "ls" } },
          {
            _tag: "Append",
            part: {
              type: "dynamic-tool",
              toolCallId: "call-1",
              toolName: "bash",
              state: "input-available",
              input: { script: "ls" },
              timestamp: 100,
            },
            trackInBlock: false,
            skipPartialWrite: true,
          },
        ],
        lastPartTimestamp: 100,
      });
      const output = [{ url: "https://example.com" }];
      expect(steps[1]).toEqual({
        intents: [
          { _tag: "SetToolCallOutput", toolCallId: "call-1", output },
          {
            _tag: "FinishToolCall",
            toolCallId: "call-1",
            toolName: "bash",
            output,
            providerExecuted: undefined,
            nativeServerTool: null,
            modelOnlyNotifications: undefined,
            errorText: undefined,
          },
        ],
        lastPartTimestamp: 100,
      });
      expect(state.toolCalls.has("call-1")).toBe(true);
    });

    test("ask_user_question flushes the partial after the append", () => {
      const { steps } = replay([[toolCall("ask_user_question"), 100]]);
      expect(tags(steps[0])).toEqual([
        "RecordToolCall",
        "LogToolCall",
        "Append",
        "FlushPartialWrite",
      ]);
    });

    test("only provider-executed calls on the Anthropic Messages wire are server tools", () => {
      const serverTool = (anthropicMessagesWire: boolean, providerExecuted: boolean) => {
        const { steps } = replay([[toolCall("web_search", { providerExecuted }), 100]], {
          anthropicMessagesWire,
        });
        const record = steps[0].intents[0];
        return record._tag === "RecordToolCall" ? record.anthropicServerTool : null;
      };
      expect([serverTool(true, true), serverTool(true, false), serverTool(false, true)]).toEqual([
        true,
        false,
        false,
      ]);
    });

    test("a web search result keeps its ciphertext only when it replays natively", () => {
      const results = [
        {
          type: "web_search_result",
          url: "https://example.com",
          title: "Example",
          pageAge: null,
          encryptedContent: "enc",
        },
      ];
      const stripped = [
        { type: "web_search_result", url: "https://example.com", title: "Example", pageAge: null },
      ];
      const search = toolCall("web_search", { providerExecuted: true, input: { query: "xum" } });
      const result = (output: unknown): FoldablePart => ({
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "web_search",
        output,
        providerExecuted: true,
      });
      const stored = (between: FoldablePart[], output: unknown = results, wire = true) => {
        const sequence: Array<[FoldablePart, number]> = [search, ...between, result(output)].map(
          (part) => [part, 100]
        );
        const finish = replay(sequence, { anthropicMessagesWire: wire })
          .steps.at(-1)
          ?.intents.find((intent) => intent._tag === "FinishToolCall");
        return finish?._tag === "FinishToolCall"
          ? { native: finish.nativeServerTool, output: finish.output }
          : null;
      };
      // The result right after its call, in the same step, on the Anthropic wire.
      expect(stored([])).toEqual({ native: "inline", output: results });
      // Deferred: the result opens the step after its call's (a parallel client call between).
      const bash: FoldablePart = { ...toolCall("bash"), toolCallId: "call-2" };
      expect(stored([bash, { type: "start-step" }])).toEqual({
        native: "deferred",
        output: results,
      });
      // A client call between them in its step: the request still sends the call and its result
      // together, before the client call (the AI SDK sends client calls last).
      expect(stored([bash])).toEqual({ native: "inline", output: results });
      // A result the SDK's replay schema rejects (no url), one the API rejects (its title null,
      // or missing as the SDK streams a null title), and any other wire.
      expect(stored([], [{ ...results[0], url: undefined }])?.native).toBe(null);
      const { title: _title, ...untitled } = results[0];
      const { title: _strippedTitle, ...untitledStripped } = stripped[0];
      expect(stored([], [{ ...untitled, title: null }])?.native).toBe(null);
      expect(stored([], [untitled])).toEqual({ native: null, output: [untitledStripped] });
      expect(stored([], results, false)).toEqual({ native: null, output: stripped });
    });

    test("a result without a tracked call is logged as an orphan and still completed", () => {
      const { steps } = replay([
        [
          {
            type: "tool-result",
            toolCallId: "lost",
            toolName: "web_search",
            output: "ok",
            providerExecuted: true,
          },
          100,
        ],
      ]);
      expect(steps[0].intents).toEqual([
        { _tag: "LogOrphanToolResult", toolCallId: "lost", toolName: "web_search", output: "ok" },
        {
          _tag: "FinishToolCall",
          toolCallId: "lost",
          toolName: "web_search",
          output: "ok",
          providerExecuted: true,
          nativeServerTool: null,
          modelOnlyNotifications: undefined,
          errorText: undefined,
        },
      ]);
    });

    test("a tool error becomes a failed tool output whatever the error's form", () => {
      const cyclic: Record<string, unknown> = { code: 7 };
      cyclic.self = cyclic;
      const errorText = (error: unknown) => {
        const { steps } = replay([
          [{ type: "tool-error", toolCallId: "call-1", toolName: "bash", error }, 100],
        ]);
        expect(tags(steps[0])).toEqual(["LogToolError", "FinishToolCall"]);
        const finish = steps[0].intents[1];
        return finish._tag === "FinishToolCall" ? finish.output : null;
      };
      expect(errorText("not found")).toEqual({ success: false, error: "not found" });
      expect(errorText(new Error("exit 1"))).toEqual({ success: false, error: "exit 1" });
      // A cyclic payload must not throw out of the fold.
      const cyclicOutput = errorText(cyclic) as { success: boolean; error: unknown };
      expect(cyclicOutput.success).toBe(false);
      expect(typeof cyclicOutput.error).toBe("string");
    });

    test("a client tool error keeps the error text the SDK sends the model", () => {
      const cyclic: Record<string, unknown> = { code: 7 };
      cyclic.self = cyclic;
      const sentText = (error: unknown, providerExecuted?: boolean) => {
        const { steps } = replay([
          [
            { type: "tool-error", toolCallId: "call-1", toolName: "bash", error, providerExecuted },
            100,
          ],
        ]);
        const finish = steps[0].intents[1];
        return finish._tag === "FinishToolCall" ? finish.errorText : null;
      };
      // The SDK's getErrorMessage: an Error's toString(), not its message.
      expect(sentText(new Error("exit 1"))).toBe("Error: exit 1");
      expect(sentText("not found")).toBe("not found");
      expect(sentText({ code: 7 })).toBe('{"code":7}');
      // A cyclic payload must not throw out of the fold.
      expect(typeof sentText(cyclic)).toBe("string");
      // A provider-executed error is sent as error-json, so it keeps the output form.
      expect(sentText(new Error("exit 1"), true)).toBeUndefined();
    });
  });

  describe("turn parts", () => {
    const failure = (error: unknown): Error => {
      const { steps } = replay([[{ type: "error", error }, 100]]);
      expect(tags(steps[0])).toEqual(["Fail"]);
      const fail = steps[0].intents[0];
      if (fail._tag !== "Fail") throw new Error("expected Fail");
      return fail.error;
    };

    test("an error part fails with the provider's Error object itself", () => {
      const providerError = new Error("context_length_exceeded");
      expect(failure(providerError)).toBe(providerError);
    });

    test("an error object fails with its nested message, then its own, keeping it as cause", () => {
      const nested = { error: { message: "nested" }, message: "outer" };
      const direct = { message: "outer" };
      const bare = { code: 429 };
      const errors = [failure(nested), failure(direct), failure(bare)];
      expect(errors.map((error) => error.message.length > 0)).toEqual([true, true, true]);
      expect(errors.slice(0, 2).map((error) => error.message)).toEqual(["nested", "outer"]);
      expect(errors.map((error) => error.cause)).toEqual([nested, direct, bare]);
      expect(errors[0].cause).toBe(nested);
    });

    test("a primitive error part fails with its string form and no cause", () => {
      const error = failure("socket hang up");
      expect(error.message).toBe("socket hang up");
      expect(error.cause).toBeUndefined();
    });

    test("finish records the terminal reasons it carries as strings", () => {
      const { steps } = replay([
        [{ type: "finish", finishReason: "stop", rawFinishReason: "end_turn" }, 100],
        [{ type: "finish", finishReason: "other", rawFinishReason: 3 }, 100],
      ]);
      expect(steps.map((step) => step.intents)).toEqual([
        [{ _tag: "RecordTerminalFinish", finishReason: "stop", rawFinishReason: "end_turn" }],
        [{ _tag: "RecordTerminalFinish", finishReason: "other" }],
      ]);
    });

    // (other, undefined) is streamText's synthesized default; adapters in AI SDK
    // 7.0.1xx report the same cut-off stream as `interrupted` themselves.
    test.each(["other", "interrupted"])(
      "a cut-off (%s, undefined) finish is not a terminal event",
      (finishReason) => {
        const { steps } = replay([[{ type: "finish", finishReason }, 100]]);
        expect(steps[0].intents).toEqual([
          {
            _tag: "Log",
            level: "warn",
            message: "Treating a cut-off finish as truncated stream",
            fields: { messageId: MESSAGE_ID, model: MODEL, finishReason },
          },
        ]);
      }
    );

    test("finish-step normalizes usage, then records it before the in-flight usage and the soft stop", () => {
      const { steps } = replay([
        [
          {
            type: "finish-step",
            usage: {
              inputTokens: 10,
              outputTokens: 4,
              totalTokens: 14,
              inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 5 },
              outputTokenDetails: { reasoningTokens: 2 },
            },
            providerMetadata: { anthropic: { stopSequence: null } },
          },
          100,
        ],
      ]);
      expect(steps[0].intents).toEqual([
        {
          _tag: "RecordStepUsage",
          usage: {
            inputTokens: 10,
            outputTokens: 4,
            totalTokens: 14,
            reasoningTokens: 2,
            cachedInputTokens: 3,
          },
          providerMetadata: { anthropic: { stopSequence: null, cacheCreationInputTokens: 5 } },
        },
        { _tag: "RecordInFlightUsage" },
        { _tag: "CheckSoftCancel" },
      ]);
    });

    test("finish-step reports dropped thinking first, at info only for prefix-binding drops", () => {
      const levelFor = (reason: string) => {
        const { steps } = replay([
          [
            {
              type: "finish-step",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              providerMetadata: {
                anthropic: {
                  inputTransformations: [{ type: "thinking_dropped", path: "messages.1", reason }],
                },
              },
            },
            100,
          ],
        ]);
        expect(tags(steps[0])).toEqual([
          "Log",
          "RecordStepUsage",
          "RecordInFlightUsage",
          "CheckSoftCancel",
        ]);
        const logIntent = steps[0].intents[0];
        return logIntent._tag === "Log" ? logIntent.level : null;
      };
      expect([levelFor("prefix_binding_mismatch"), levelFor("model_binding_mismatch")]).toEqual([
        "info",
        "debug",
      ]);
    });

    test("text-end checks for a soft stop, start parts do nothing, unknown parts go to the tool-delta emitter", () => {
      const delta: FoldablePart = { type: "tool-call-delta", toolCallId: "c", argsTextDelta: "{" };
      const { steps } = replay([
        [{ type: "text-end" }, 100],
        [{ type: "start" }, 100],
        [{ type: "text-start" }, 100],
        [delta, 100],
      ]);
      expect(steps.map((step) => step.intents)).toEqual([
        [{ _tag: "CheckSoftCancel" }],
        [],
        [],
        [{ _tag: "EmitToolCallDelta", part: delta }],
      ]);
    });
  });
});
