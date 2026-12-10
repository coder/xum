import { describe, expect, test } from "bun:test";
import type { ModelMessage, ToolResultPart } from "ai";
import { placeDeferredServerToolResults } from "./anthropicServerToolReplay";

const call = (id: string) => ({
  type: "tool-call" as const,
  toolCallId: id,
  toolName: "web_search",
  input: { query: id },
  providerExecuted: true,
});
const result = (id: string): ToolResultPart => ({
  type: "tool-result",
  toolCallId: id,
  toolName: "web_search",
  output: { type: "json", value: [{ url: `https://example.com/${id}` }] },
});
const text = (value: string) => ({ type: "text" as const, text: value });
const clientResult = (id: string): ModelMessage => ({
  role: "tool",
  content: [{ ...result(id), toolName: "bash", output: { type: "text", value: "ok" } }],
});

describe("placeDeferredServerToolResults", () => {
  test("a request with no deferred or open search is returned as it is", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "search" },
      { role: "assistant", content: [call("s1"), result("s1"), text("done")] },
    ];
    expect(placeDeferredServerToolResults(messages, new Map())).toBe(messages);
  });

  test("a deferred result moves to the start of the next step's assistant message", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "search and run" },
      { role: "assistant", content: [call("s1"), result("s1"), call("c1")] },
      clientResult("c1"),
      { role: "assistant", content: [text("both done")] },
    ];
    expect(placeDeferredServerToolResults(messages, new Map([["s1", "deferred"]]))).toEqual([
      messages[0],
      { role: "assistant", content: [call("s1"), call("c1")] },
      clientResult("c1"),
      { role: "assistant", content: [result("s1"), text("both done")] },
    ]);
  });

  test("a deferred result with no later step goes in its own message before the next user row", () => {
    const messages: ModelMessage[] = [
      { role: "assistant", content: [call("s1"), result("s1"), call("c1")] },
      clientResult("c1"),
      { role: "user", content: "next" },
    ];
    expect(placeDeferredServerToolResults(messages, new Map([["s1", "deferred"]]))).toEqual([
      { role: "assistant", content: [call("s1"), call("c1")] },
      clientResult("c1"),
      { role: "assistant", content: [result("s1")] },
      { role: "user", content: "next" },
    ]);
  });

  test("a deferred result at the end of the request still goes out after the step's results", () => {
    const messages: ModelMessage[] = [
      { role: "assistant", content: [call("s1"), result("s1"), call("c1")] },
      clientResult("c1"),
    ];
    expect(placeDeferredServerToolResults(messages, new Map([["s1", "deferred"]]))).toEqual([
      { role: "assistant", content: [call("s1"), call("c1")] },
      clientResult("c1"),
      { role: "assistant", content: [result("s1")] },
    ]);
  });

  test("an open call leaves with its stand-in result, and a message left empty is dropped", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "search" },
      { role: "assistant", content: [call("s1"), result("s1")] },
      { role: "assistant", content: [text("kept")] },
    ];
    expect(placeDeferredServerToolResults(messages, new Map([["s1", "open"]]))).toEqual([
      messages[0],
      { role: "assistant", content: [text("kept")] },
    ]);
  });

  test("an assistant message with string content passes through", () => {
    const messages: ModelMessage[] = [
      { role: "assistant", content: "plain" },
      { role: "user", content: "next" },
    ];
    expect(placeDeferredServerToolResults(messages, new Map([["s9", "deferred"]]))).toEqual(
      messages
    );
  });
});
