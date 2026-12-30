/** A replay's newest steps, and that the pages behind them give back exactly what was left out. */
import { describe, expect, test } from "bun:test";
import type { OnChatEvent } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import {
  atRecentSteps,
  earlierParts,
  RECENT_STEPS_CHARS,
  withRecentSteps,
  type EarlierParts,
} from "./chatRecentSteps";

type Part = MuxMessage["parts"][number];
const STEP = "x".repeat(4000);
const call = (toolCallId: string, toolName = "bash", input: unknown = { script: toolCallId }) =>
  ({
    type: "dynamic-tool",
    toolCallId,
    toolName,
    input,
    state: "output-available",
    output: { success: true, output: STEP },
  }) satisfies Part;
const text = (value: string): Part => ({ type: "text", text: value });
/** `n` steps, each some thinking and a call. */
const steps = (prefix: string, n: number): Part[] =>
  Array.from({ length: n }, (_, i): Part[] => [
    { type: "reasoning", text: `think ${i}` },
    call(`${prefix}${i}`),
  ]).flat();
const row = (id: string, parts: Part[]) => ({
  ...createMuxMessage(id, "assistant", "", {}),
  parts,
  type: "message" as const,
});
const CAUGHT_UP: OnChatEvent = { type: "caught-up", historyReplayStatus: "complete" };

interface Cut {
  earlier?: EarlierParts;
}
const earlierOf = (event: unknown) => (event as Cut).earlier;
const idsOf = (parts: readonly unknown[]) =>
  parts.flatMap((part) => (part as { toolCallId?: string }).toolCallId ?? []);

async function collect(events: OnChatEvent[]): Promise<OnChatEvent[]> {
  const source = (async function* () {
    yield* await Promise.resolve(events);
  })();
  const seen: OnChatEvent[] = [];
  for await (const event of atRecentSteps(source, true)) seen.push(event);
  return seen;
}

describe("recent steps", () => {
  test("a long turn arrives as its end, and the pages behind it rebuild it exactly", async () => {
    const whole = [...steps("s", 60), text("All done.")];
    const [cut] = await collect([row("a1", whole), CAUGHT_UP]);
    if (cut.type !== "message") throw new Error("no row");
    expect(JSON.stringify(cut).length).toBeLessThan(RECENT_STEPS_CHARS + 2000);
    expect(cut.parts.at(-1)).toEqual(text("All done."));

    let parts: unknown[] = cut.parts;
    let earlier = earlierOf(cut);
    expect(earlier).toMatchObject({ steps: 60 - idsOf(parts).length });
    let pages = 0;
    while (earlier) {
      expect(earlier.count).toBe(whole.length - parts.length);
      const page = earlierParts(whole, earlier.throughToolCallId);
      if (!page) throw new Error("no page");
      expect(JSON.stringify(page.parts).length).toBeLessThan(RECENT_STEPS_CHARS + 5000);
      parts = [...page.parts, ...parts];
      earlier = page.earlier;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(parts).toEqual(whole);
  });

  test("older turns keep their answer and give their steps up first", async () => {
    const replay = [
      row("a1", [...steps("old", 20), text("First answer.")]),
      row("a2", [...steps("new", 20), text("Second answer.")]),
    ];
    const [old, latest] = await collect([...replay, CAUGHT_UP]);
    if (old.type !== "message" || latest.type !== "message") throw new Error("no rows");
    expect(old.parts).toEqual([text("First answer.")]);
    expect(earlierOf(old)?.steps).toBe(20);
    expect(idsOf(latest.parts)).toContain("new19");
    // A page of older history is cut the same way.
    expect(withRecentSteps({ messages: replay }, true).messages).toEqual([old, latest]);
    expect(withRecentSteps({ messages: replay }, undefined).messages).toEqual(replay);
  });

  test("a question and the last todo list left out still come along", async () => {
    const todo = (id: string) => call(id, "todo_write", { todos: [] });
    const whole = [
      todo("todo-1"),
      call("ask", "ask_user_question", { questions: [] }),
      todo("todo-2"),
    ];
    const [cut] = await collect([row("a1", [...whole, ...steps("s", 30)]), CAUGHT_UP]);
    expect(idsOf(earlierOf(cut)?.parts ?? [])).toEqual(["ask", "todo-2"]);
  });

  test("a turn without tool calls, or that fits, is not touched", async () => {
    const events = [
      row("a1", [text("y".repeat(3 * RECENT_STEPS_CHARS))]),
      row("a2", [call("one"), text("ok")]),
      CAUGHT_UP,
    ];
    const seen = await collect(events);
    expect(seen.slice(0, 1)).toEqual(events.slice(0, 1));
    expect(seen.at(-1)).toEqual(CAUGHT_UP);
    expect(earlierOf(seen[0])).toBeUndefined();
  });

  describe("a running turn", () => {
    const at = { workspaceId: "ws", messageId: "live", timestamp: 1 };
    const start: OnChatEvent = {
      type: "stream-start",
      workspaceId: "ws",
      messageId: "live",
      model: "anthropic:test",
      historySequence: 3,
      startTime: 1,
      replay: true,
    };
    const step = (toolCallId: string, ends = true): OnChatEvent[] => {
      const tool = { ...at, toolCallId, toolName: "bash" };
      const begin: OnChatEvent[] = [
        { type: "reasoning-delta", ...at, delta: `before ${toolCallId}`, tokens: 1 },
        { type: "tool-call-start", ...tool, args: { script: toolCallId }, tokens: 1 },
      ];
      return ends
        ? [...begin, { type: "tool-call-end", ...tool, result: { success: true, output: STEP } }]
        : begin;
    };
    const many = Array.from({ length: 40 }, (_, i) => step(`t${i}`)).flat();
    const starts = (events: OnChatEvent[]) =>
      events.flatMap((e) => (e.type === "tool-call-start" ? [e.toolCallId] : []));

    test("brings its newest steps and says what came before", async () => {
      const seen = await collect([row("a1", steps("old", 9)), start, ...many, CAUGHT_UP]);
      expect(JSON.stringify(seen).length).toBeLessThan(RECENT_STEPS_CHARS + 8000);
      const kept = starts(seen);
      expect(kept.at(-1)).toBe("t39");
      const earlier = earlierOf(seen.find((e) => e.type === "stream-start"));
      expect(earlier).toEqual({
        throughToolCallId: `t${39 - kept.length}`,
        count: 2 * (40 - kept.length),
        steps: 40 - kept.length,
        hasText: false,
        parts: [],
      });
      // No event of a call that is not there.
      const ended = seen.flatMap((e) => (e.type === "tool-call-end" ? [e.toolCallId] : []));
      expect(ended).toEqual(kept);
    });

    test("keeps a call that still runs, whose result comes later", async () => {
      const seen = await collect([start, ...step("slow", false), ...many, CAUGHT_UP]);
      expect(starts(seen)[0]).toBe("slow");
    });
  });

  test("heartbeats pass while the replay is held; live events pass after it", async () => {
    const heartbeat: OnChatEvent = { type: "heartbeat" };
    const live: OnChatEvent = {
      type: "stream-delta",
      workspaceId: "ws",
      messageId: "live",
      delta: "hi",
      tokens: 1,
      timestamp: 1,
    };
    const first = row("a1", [text("ok")]);
    expect(await collect([first, heartbeat, CAUGHT_UP, live])).toEqual([
      heartbeat,
      first,
      CAUGHT_UP,
      live,
    ]);
    // A subscription that ends early loses nothing.
    expect(await collect([first])).toEqual([first]);
  });

  test("a finished turn does not send the whole turn again", async () => {
    const end: OnChatEvent = {
      type: "stream-end",
      workspaceId: "ws",
      messageId: "live",
      metadata: { model: "anthropic:test" },
      parts: [...steps("s", 60), text("All done.")].filter((part) => part.type !== "file"),
    };
    const [, seen] = await collect([CAUGHT_UP, end]);
    expect(JSON.stringify(seen).length).toBeLessThan(RECENT_STEPS_CHARS + 2000);
    expect(earlierOf(seen)?.steps).toBeGreaterThan(40);
  });
});
