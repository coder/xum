import { describe, expect, test } from "bun:test";
import { createMuxMessage, type MuxMessage, type MuxToolPart } from "@/common/types/message";
import {
  INDEX_TEXT_CHUNK_CHARS,
  INDEX_TOOL_INPUT_MAX_CHARS,
  INDEX_TOOL_OUTPUT_MAX_CHARS,
  projectMessageParts,
} from "./projection";

function toolPart(toolName: string, input: unknown, output?: unknown): MuxToolPart {
  const part: MuxToolPart = {
    type: "dynamic-tool",
    toolCallId: `call-${toolName}`,
    toolName,
    state: "output-available",
    input,
    output,
  };
  return part;
}

function userRow(text: string, metadata: MuxMessage["metadata"] = {}): MuxMessage {
  return createMuxMessage("u", "user", text, { historySequence: 4, timestamp: 1_000, ...metadata });
}

describe("projectMessageParts", () => {
  test("marks only rows a person typed as human", () => {
    const human = (metadata?: MuxMessage["metadata"]) =>
      projectMessageParts(userRow("hello", metadata)).map((entry) => entry.human);
    expect(human()).toEqual([true]);
    expect(human({ muxMetadata: { type: "agent-skill" } } as MuxMessage["metadata"])).toEqual([
      true,
    ]);
    expect(human({ synthetic: true, uiVisible: true })).toEqual([false]);
    expect(human({ retrySendOptions: { agentInitiated: true } } as MuxMessage["metadata"])).toEqual(
      [false]
    );
    expect(
      projectMessageParts(createMuxMessage("a", "assistant", "hello", { historySequence: 5 })).map(
        (entry) => entry.human
      )
    ).toEqual([false]);
  });

  test("splits one assistant row into one entry per indexable part", () => {
    const message = createMuxMessage("a", "assistant", "", { historySequence: 9, timestamp: 77 }, [
      { type: "reasoning", text: "private chain of thought" },
      { type: "text", text: "Looking at server.lock" },
      toolPart("bash", { script: "ls" }, { output: "a.txt\nb.txt" }),
      toolPart("session_history", { action: "search" }, { items: [] }),
      toolPart("receive_agent_message", {}, { message: "peer says hi" }),
    ]);
    const entries = projectMessageParts(message);
    expect(entries.map((entry) => [entry.part, entry.kind, entry.toolName])).toEqual([
      [1, "text", null],
      [2, "tool", "bash"],
      [4, "peer", "receive_agent_message"],
    ]);
    expect(entries.every((entry) => entry.seq === 9 && entry.ts === 77)).toBe(true);
    expect(entries[1].content).toBe("[bash] script: ls => output: a.txt\nb.txt");
    expect(entries.some((entry) => entry.content.includes("chain of thought"))).toBe(false);
  });

  test("joins a streamed reply's text deltas into one entry per run", () => {
    const delta = (text: string, timestamp: number) => ({ type: "text" as const, text, timestamp });
    const entries = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, [
        delta("I", 10),
        delta("'ll design", 11),
        delta(" question", 12),
        toolPart("file_read", { path: "a.ts" }, "ok"),
        delta("done", 20),
      ])
    );
    expect(entries.map((entry) => [entry.part, entry.kind, entry.ts])).toEqual([
      [0, "text", 10],
      [3, "tool", null],
      [4, "text", 20],
    ]);
    // A quoted phrase across two deltas is now inside one entry.
    expect(entries[0].content).toBe("I'll design question");
  });

  test("stores a long streamed reply as chunks at its run's part indexes", () => {
    // 40 deltas of about 1,000 characters each: one entry would outgrow a read's result budget.
    const deltas = Array.from({ length: 40 }, (_, i) => ({
      type: "text" as const,
      text: `${Array.from({ length: 100 }, (_, j) => `w${i}x${j}`).join(" ")} `,
    }));
    const text = deltas.map((delta) => delta.text).join("");
    const entries = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, deltas)
    );
    expect(entries.length).toBeGreaterThan(1);
    expect(entries.map((entry) => entry.part)).toEqual(entries.map((_, i) => i));
    expect(entries.every((entry) => entry.content.length <= INDEX_TEXT_CHUNK_CHARS)).toBe(true);
    // Each chunk ends at a word boundary, and together they are the reply.
    expect(entries.slice(0, -1).every((entry) => entry.content.endsWith(" "))).toBe(true);
    expect(entries.map((entry) => entry.content).join("")).toBe(text);
  });

  test("a single huge part stays one entry: its run has one part index", () => {
    const text = "word ".repeat(3 * INDEX_TEXT_CHUNK_CHARS);
    const entries = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, [
        { type: "text", text: "intro " },
        { type: "text", text },
      ])
    );
    // Two indexes for four chunks: the second index holds the remainder.
    expect(entries.map((entry) => entry.part)).toEqual([0, 1]);
    expect(entries[0].content.length).toBeLessThanOrEqual(INDEX_TEXT_CHUNK_CHARS);
    expect(entries.map((entry) => entry.content).join("")).toBe(`intro ${text}`);
  });

  test("redacts a secret that a stream split across two deltas", () => {
    const body = "a".repeat(36);
    const [entry] = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, [
        { type: "text", text: "token ghp_" },
        { type: "text", text: `${body} end` },
      ])
    );
    expect(entry.content).toContain("[redacted]");
    expect(entry.content).not.toContain(body);
  });

  test("clips each side of a tool call with a visible marker", () => {
    const [entry] = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, [
        toolPart("file_read", { path: "x".repeat(5_000) }, "y".repeat(9_000)),
      ])
    );
    const [input, output] = entry.content.split(" => ");
    expect(input).toContain("[clipped");
    expect(output).toContain("[clipped");
    expect(input.length).toBeLessThan(INDEX_TOOL_INPUT_MAX_CHARS + 100);
    expect(output.length).toBeLessThan(INDEX_TOOL_OUTPUT_MAX_CHARS + 100);
  });

  test("indexes a tool output's numbers and booleans, not its functions", () => {
    const [entry] = projectMessageParts(
      createMuxMessage("a", "assistant", "", { historySequence: 1 }, [
        toolPart("bash", { script: "ls" }, { exitCode: 42, ok: false, bytes: 7n, fn: () => 1 }),
      ])
    );
    expect(entry.content).toContain("exitCode: 42");
    expect(entry.content).toContain("ok: false");
    expect(entry.content).toContain("bytes: 7");
    expect(entry.content).not.toContain("=> 1");
  });

  test("yields nothing for hidden rows and rows without an item ID", () => {
    expect(projectMessageParts(userRow("x", { synthetic: true }))).toEqual([]);
    expect(projectMessageParts(userRow("x", { contextBudgetRejected: true }))).toEqual([]);
    expect(projectMessageParts(createMuxMessage("n", "user", "no sequence"))).toEqual([]);
  });

  test("labels compaction summaries", () => {
    const entries = projectMessageParts(
      createMuxMessage("s", "assistant", "Summary of the work", {
        historySequence: 3,
        compacted: "user",
        compactionBoundary: true,
      })
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["summary"]);
  });
});
