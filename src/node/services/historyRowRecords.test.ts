import { describe, expect, test } from "bun:test";

import { MuxMessageSchema } from "@/common/orpc/schemas/message";
import { createMuxMessage } from "@/common/types/message";
import { Err } from "@/common/types/result";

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

  // Self-healing: a lost record only costs the prompt cache, so the request still goes out.
  test("a failed write resolves instead of failing the request", async () => {
    const failing = { updateHistory: () => Promise.resolve(Err("disk full")) };
    const row = createMuxMessage("a1", "assistant", "working", { partial: true });
    await expect(
      recordOnHistoryRow(failing, "workspace", row, { interruptedSentinelSent: true })
    ).resolves.toBeUndefined();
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
    expect(parseHistoryRow(line)).toEqual(JSON.parse(line));
    expect(MuxMessageSchema.safeParse(JSON.parse(line)).success).toBe(true);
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
