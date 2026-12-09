import { describe, expect, test } from "bun:test";

import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Err, Ok } from "@/common/types/result";

import { parseHistoryRow } from "./historyScanner";
import { recordOnHistoryRow } from "./historyRowRecords";
import { createTestHistoryService } from "./testHistoryService";

describe("recordOnHistoryRow", () => {
  test("adds the record to the stored row and keeps its other metadata", async () => {
    const { historyService, cleanup } = await createTestHistoryService();
    try {
      const u1 = createMuxMessage("u1", "user", "hello", { historySequence: 0 });
      const a1 = createMuxMessage("a1", "assistant", "working", {
        historySequence: 1,
        partial: true,
        model: "anthropic:claude-sonnet-4-5",
      });
      for (const row of [u1, a1]) {
        expect((await historyService.appendToHistory("workspace", row)).success).toBe(true);
      }
      await recordOnHistoryRow(historyService, "workspace", a1, { interruptedSentinelSent: true });

      const stored = await historyService.getHistoryFromLatestBoundary("workspace");
      if (!stored.success) throw new Error(stored.error);
      expect(stored.data.map((row) => row.metadata)).toEqual([
        u1.metadata,
        { ...a1.metadata, interruptedSentinelSent: true },
      ]);
    } finally {
      await cleanup();
    }
  });

  test("a row that holds every record already is not written again", async () => {
    const writes: string[] = [];
    const counting = {
      updateHistory: (_workspaceId: string, message: { id: string }) => {
        writes.push(message.id);
        return Promise.resolve(Ok(undefined));
      },
    };
    const marked = createMuxMessage("a1", "assistant", "working", {
      partial: true,
      interruptedSentinelSent: true,
      mcpAppContextHash: "h1",
    });
    await recordOnHistoryRow(counting, "workspace", marked, { interruptedSentinelSent: true });
    await recordOnHistoryRow(counting, "workspace", marked, { mcpAppContextHash: "h1" });
    expect(writes).toEqual([]);
    // One record that differs is a write.
    await recordOnHistoryRow(counting, "workspace", marked, { mcpAppContextHash: "h2" });
    const unmarked = createMuxMessage("a2", "assistant", "working", { partial: true });
    await recordOnHistoryRow(counting, "workspace", unmarked, { interruptedSentinelSent: true });
    expect(writes).toEqual(["a1", "a2"]);
  });

  // Self-healing: a lost record only costs the prompt cache, so the request still goes out.
  test("a failed write resolves instead of failing the request", async () => {
    const failing = { updateHistory: () => Promise.resolve(Err("disk full")) };
    const row = createMuxMessage("a1", "assistant", "working", { partial: true });
    // Resolving at all is the behavior: a rejection would fail this test.
    await recordOnHistoryRow(failing, "workspace", row, { interruptedSentinelSent: true });
  });
});

// Decision F16 A, downgrade safety: these readers are unchanged from the builds before the mark,
// so such a build reads a marked row as itself; its addInterruptedSentinel then treats the row as
// an unmarked one (modelMessageTransform.test.ts).
describe("a row marked interruptedSentinelSent, read by the history readers", () => {
  const marked = createMuxMessage("a1", "assistant", "working", {
    historySequence: 1,
    partial: true,
    interruptedSentinelSent: true,
  });

  test("the chat.jsonl row parser and the message schema keep the row", () => {
    const line = JSON.stringify(marked);
    const parsed: unknown = JSON.parse(line);
    expect(parseHistoryRow(line)).toEqual(parsed as MuxMessage);
    expect(MuxMessageSchema.safeParse(parsed).success).toBe(true);
  });

  test("a stored marked row reads back with its mark", async () => {
    const { historyService, cleanup } = await createTestHistoryService();
    try {
      expect((await historyService.appendToHistory("workspace", marked)).success).toBe(true);
      const stored = await historyService.getHistoryFromLatestBoundary("workspace");
      if (!stored.success) throw new Error(stored.error);
      expect(stored.data.map((row) => [row.id, row.metadata?.interruptedSentinelSent])).toEqual([
        ["a1", true],
      ]);
    } finally {
      await cleanup();
    }
  });
});
