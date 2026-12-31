/**
 * What a client on a slow link receives through the real procedures: onChat at `trimmed` and
 * `waits` detail, readWaits for many chats, and history.getParts for the parts that were cut.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { createRouterClient } from "@orpc/server";
import { ChatMuxMessageSchema } from "@/common/orpc/schemas/stream";
import type { OnChatEvent } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import {
  createAgentSessionHarness,
  type AgentSessionHarness,
} from "@/node/services/agentSession.testHarness";
import type { ActiveStreamInfo } from "@/node/services/turnEngine/types";
import { buildHistoryEditPrecondition } from "@/common/utils/history/editTruncation";
import { atDetail, TRIM_ABOVE_CHARS, withChatDetail } from "./chatEventDetail";
import { orpcContextFromDoubles } from "./orpcContextDoubles.testHarness";
import { router } from "./router";

const workspaceId = "ws-detail";
const LARGE = "x".repeat(TRIM_ABOVE_CHARS * 4);
const IMAGE = `data:image/png;base64,${LARGE}`;

type Part = MuxMessage["parts"][number];
const tool = (toolCallId: string, toolName: string, input: unknown, output?: unknown): Part =>
  output === undefined
    ? { type: "dynamic-tool", toolCallId, toolName, input, state: "input-available" }
    : { type: "dynamic-tool", toolCallId, toolName, input, state: "output-available", output };

const LOCATION = { workspacePath: "/w", projectPath: "/p" };
const STREAM_INFO: Omit<ActiveStreamInfo, "messageId" | "parts"> = {
  model: "anthropic:test",
  historySequence: 1,
  startTime: 1,
  currentStepStartIndex: 0,
  stepStartIndices: [],
  toolCompletionTimestamps: new Map(),
};

const question = { questions: [{ question: "Which one?", header: "Pick", options: [] }] };
const HISTORY: MuxMessage[] = [
  createMuxMessage("u1", "user", "look at this", { timestamp: 1 }, [
    { type: "file", url: IMAGE, mediaType: "image/png", filename: "shot.png" },
  ]),
  createMuxMessage("a1", "assistant", "Done.", { timestamp: 2, model: "anthropic:test" }, [
    tool(
      "bash-1",
      "bash",
      { script: "make test" },
      { success: true, output: `${LARGE}148 passed` }
    ),
    tool(
      "shot-1",
      "browser",
      {},
      { type: "content", value: [{ type: "media", mediaType: "image/png", data: LARGE }] }
    ),
    tool("edit-1", "file_edit_insert", {}, { success: true, diff: LARGE }),
    tool("ask-1", "ask_user_question", question),
  ]),
];

describe("chat event detail", () => {
  let harness: AgentSessionHarness | undefined;
  afterEach(async () => {
    mock.restore();
    await harness?.session.dispose();
    await harness?.cleanup();
    harness = undefined;
  });

  async function createClient(getStreamInfo: () => ActiveStreamInfo | undefined = () => undefined) {
    const created = await createAgentSessionHarness({
      workspaceId,
      aiServiceOverrides: {
        getStreamInfo: mock(() => undefined),
        replayStream: mock(() => Promise.resolve()),
      },
      initStateManagerOverrides: { replayInit: mock(() => Promise.resolve()) },
    });
    harness = created;
    expect(
      (await created.historyService.appendManyToHistory(workspaceId, structuredClone(HISTORY)))
        .success
    ).toBe(true);
    const context = orpcContextFromDoubles({
      workspaceService: {
        getOrCreateSession: () => created.session,
        getHistoryLoadMoreWithBridgeCalls: () =>
          Promise.resolve({
            messages: structuredClone(HISTORY).map((row) => ({ ...row, type: "message" as const })),
            nextCursor: null,
            hasOlder: false,
          }),
      },
      config: { findWorkspace: (id: string) => (id === workspaceId ? LOCATION : null) },
      historyService: created.historyService,
      streamManager: { getStreamInfo },
    });
    return createRouterClient(router(), { context });
  }

  async function replay(events: AsyncIterable<OnChatEvent>): Promise<OnChatEvent[]> {
    const seen: OnChatEvent[] = [];
    for await (const event of events) {
      seen.push(event);
      if (event.type === "caught-up") return seen;
    }
    throw new Error("ended before caught-up");
  }

  const rowsOf = (events: OnChatEvent[]) =>
    events.flatMap((event) => (event.type === "message" ? [event] : []));

  test("trimmed keeps every part, cuts large payloads and marks them", async () => {
    const client = await createClient();
    const rows = rowsOf(
      await replay(await client.workspace.onChat({ workspaceId, detail: "trimmed" }))
    );
    expect(JSON.stringify(rows).length).toBeLessThan(LARGE.length + 3 * TRIM_ABOVE_CHARS);

    const file = rows[0].parts.find((part) => part.type === "file");
    expect(file).toMatchObject({
      url: "",
      mediaType: "image/png",
      filename: "shot.png",
      trimmed: true,
    });
    const [bash, shot, edit, ask] = rows[1].parts.filter((part) => part.type === "dynamic-tool");
    expect(bash).toMatchObject({ trimmed: true, input: { script: "make test" } });
    // The end of a command's output holds its summary.
    expect(JSON.stringify(bash)).toContain("148 passed");
    // Half a base64 payload is no image: no bytes at all, but still a card.
    expect(shot).toMatchObject({
      trimmed: true,
      output: { value: [{ mediaType: "image/png", data: "" }] },
    });
    // The transcript draws a diff and a question whole.
    expect(edit).toMatchObject({ output: { diff: LARGE } });
    expect(edit).not.toHaveProperty("trimmed");
    expect(ask).toMatchObject({ input: question });
  });

  // Foundation refuses JSON with half a surrogate pair, and the phone drops the event.
  test("no cut splits an emoji", () => {
    const isWhole = (event: OnChatEvent) => !/\\ud[89a-f]/i.test(JSON.stringify(event));
    for (let shift = 0; shift < 2; shift += 1) {
      const emoji = "x".repeat(shift) + "😀".repeat(TRIM_ABOVE_CHARS) + "y".repeat(shift);
      const row = createMuxMessage("a3", "assistant", emoji, {}, [
        tool("bash-3", "bash", {}, { success: true, output: emoji }),
      ]);
      const event = ChatMuxMessageSchema.parse({ ...row, type: "message" });
      expect(isWhole(withChatDetail(event, "trimmed"))).toBe(true);
      expect(isWhole(withChatDetail(event, "waits"))).toBe(true);
    }
  });

  describe("a running turn", () => {
    const at = { workspaceId, messageId: "a2", timestamp: 1 };
    const ask = { ...at, toolCallId: "ask-2", toolName: "ask_user_question" };
    const bash = { ...at, toolCallId: "bash-2", toolName: "bash" };
    const LIVE: OnChatEvent[] = [
      { type: "stream-delta", ...at, delta: "Working", tokens: 1 },
      { type: "tool-call-start", ...bash, args: { script: LARGE }, tokens: 1 },
      { type: "tool-call-end", ...bash, result: { success: true, output: `${LARGE}148 passed` } },
      {
        type: "tool-call-start",
        ...at,
        toolCallId: "read-2",
        toolName: "file_read",
        args: {},
        tokens: 1,
      },
      { type: "tool-call-start", ...ask, args: question, tokens: 1 },
    ];

    async function seen(detail: "trimmed" | "waits"): Promise<OnChatEvent[]> {
      const events: OnChatEvent[] = [];
      const live = (async function* () {
        yield* await Promise.resolve(LIVE);
      })();
      for await (const event of atDetail(live, detail)) events.push(event);
      return events;
    }

    test("trimmed cuts large payloads, also of a call that has just ended", async () => {
      const [delta, start, end, ...rest] = await seen("trimmed");
      expect(delta).toEqual(LIVE[0]);
      expect(start).toMatchObject({ toolCallId: "bash-2", trimmed: true });
      expect(end).toMatchObject({ toolCallId: "bash-2", trimmed: true });
      expect(JSON.stringify(end)).toContain("148 passed");
      expect(JSON.stringify([start, end]).length).toBeLessThan(2 * TRIM_ABOVE_CHARS);
      // Nothing large in these: they arrive as they are, unmarked.
      expect(rest).toEqual(LIVE.slice(3));
    });

    test("waits brings the question and the id of a bash call, no words and no output", async () => {
      expect(await seen("waits")).toEqual([
        { type: "tool-call-start", ...bash, args: {}, tokens: 1 },
        { type: "tool-call-end", ...bash, result: null },
        { type: "tool-call-start", ...ask, args: question, tokens: 1 },
      ]);
    });
  });

  test("a client that asks for no detail gets the stored rows", async () => {
    const client = await createClient();
    const rows = rowsOf(await replay(await client.workspace.onChat({ workspaceId })));
    expect(JSON.stringify(rows)).toContain(IMAGE);
    expect(JSON.stringify(rows)).not.toContain("trimmed");
  });

  test("an older page keeps the marks of what was cut", async () => {
    const client = await createClient();
    const page = await client.workspace.history.loadMore({
      workspaceId,
      cursor: { beforeHistorySequence: 9 },
      detail: "trimmed",
    });
    const [prompt, reply] = page.messages.flatMap((row) => (row.type === "message" ? [row] : []));
    expect(prompt.parts[1]).toMatchObject({ type: "file", url: "", trimmed: true });
    expect(reply.parts[1]).toMatchObject({ toolCallId: "bash-1", trimmed: true });
  });

  test("getParts returns whole parts from history, and the running turn's from the stream", async () => {
    let running: ActiveStreamInfo | undefined = undefined;
    const client = await createClient(() => running);
    const get = (messageId: string, ...parts: Array<{ toolCallId: string } | { index: number }>) =>
      client.workspace.history.getParts({ workspaceId, messageId, parts });
    expect(await get("u1", { index: 1 })).toMatchObject([{ type: "file", url: IMAGE }]);
    // One answer for each part asked for, in that order.
    expect(
      await get("a1", { toolCallId: "gone" }, { toolCallId: "bash-1" }, { index: 0 })
    ).toMatchObject([null, { output: { output: `${LARGE}148 passed` } }, { type: "text" }]);
    expect(await get("gone", { index: 0 })).toEqual([null]);

    const live = {
      type: "dynamic-tool" as const,
      toolCallId: "bash-1",
      toolName: "bash",
      input: {},
      state: "output-available" as const,
      output: { success: true, output: "live" },
    };
    running = { ...STREAM_INFO, messageId: "a1", parts: [live] };
    expect(await get("a1", { toolCallId: "bash-1" })).toEqual([live]);
  });

  test("editFence is the evidence a client with whole rows computes", async () => {
    const client = await createClient();
    const whole = rowsOf(await replay(await client.workspace.onChat({ workspaceId })));
    const fence = await client.workspace.history.editFence({ workspaceId, editMessageId: "u1" });
    expect<unknown>(fence).toEqual({
      success: true,
      data: buildHistoryEditPrecondition(whole as unknown as MuxMessage[], "u1"),
    });
    expect(
      await client.workspace.history.editFence({ workspaceId, editMessageId: "gone" })
    ).toEqual({ success: true, data: null });
  });

  test("readWaits answers for each known chat with what it waits for, then ends", async () => {
    const client = await createClient();
    const replays = [];
    for await (const event of await client.workspace.readWaits({
      workspaceIds: [workspaceId, "gone", workspaceId],
    })) {
      if (event.type === "replay") replays.push(event);
    }
    expect(replays.map((event) => event.workspaceId)).toEqual([workspaceId]);
    const [{ events }] = replays;
    expect(events.at(-1)).toMatchObject({ type: "caught-up", historyReplayStatus: "complete" });
    expect(JSON.stringify(events).length).toBeLessThan(TRIM_ABOVE_CHARS);
    const [prompt, reply] = rowsOf(events);
    expect(prompt).toMatchObject({ role: "user", parts: [] });
    // The alert's text and the open question.
    expect(reply.parts).toMatchObject([
      { type: "text", text: "Done." },
      // Only its id: a question asked through `xum tool` is placed by it.
      { toolName: "bash", toolCallId: "bash-1", input: {}, output: null },
      { toolName: "ask_user_question", input: question },
    ]);
  });

  test("readWaits with recentSteps answers what onChat opens a chat on", async () => {
    const client = await createClient();
    const opened = await replay(
      await client.workspace.onChat({ workspaceId, detail: "trimmed", recentSteps: true })
    );
    const replays = [];
    for await (const event of await client.workspace.readWaits({
      workspaceIds: [workspaceId],
      recentSteps: true,
    })) {
      if (event.type === "replay") replays.push(event);
    }
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({ workspaceId, recentSteps: true });
    expect(rowsOf(replays[0].events)).toEqual(rowsOf(opened));
    expect(replays[0].events.at(-1)?.type).toBe("caught-up");
  });
});
