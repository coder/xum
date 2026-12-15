import { describe, expect, test } from "bun:test";
import type { OnChatEvent, WorkspaceChatMessage } from "@/common/orpc/types";
import { createReplayBufferedStreamMessageRelay } from "./replayBufferedStreamMessageRelay";

describe("createReplayBufferedStreamMessageRelay", () => {
  test("keeps early live successor events ordered across independent replay windows", () => {
    const outputs: OnChatEvent[][] = [[], []];
    const relays = outputs.map((output) =>
      createReplayBufferedStreamMessageRelay((message) => output.push(message))
    );
    const start: OnChatEvent = {
      type: "stream-start",
      workspaceId: "workspace",
      messageId: "B",
      model: "model",
      historySequence: 1,
      startTime: 1,
    };
    const delta: OnChatEvent = {
      type: "stream-delta",
      workspaceId: "workspace",
      messageId: "B",
      delta: "live text",
      tokens: 1,
      timestamp: 20,
    };
    for (const relay of relays) {
      relay.handleSessionMessage({
        type: "stream-abort",
        workspaceId: "workspace",
        messageId: "A",
        abortReason: "user",
      });
      relay.handleSessionMessage(start);
      relay.handleSessionMessage(delta);
      relay.handleReplayMessage({
        type: "stream-lifecycle",
        workspaceId: "workspace",
        phase: "streaming",
        hadAnyOutput: true,
      });
    }
    expect(outputs.map((output) => output.map((message) => message.type))).toEqual([
      ["stream-lifecycle"],
      ["stream-lifecycle"],
    ]);
    relays[0].handleReplayMessage({ ...start, replay: true });
    relays[0].handleReplayMessage({ ...delta, replay: true });
    relays[0].finishReplay();
    // The second replay has its own cursor window and has not reached B's snapshot yet.
    expect(outputs[1]).toHaveLength(1);
    relays[1].handleReplayMessage({ ...start, replay: true });
    relays[1].finishReplay();
    for (const output of outputs) {
      expect(output.map((message) => message.type)).toEqual([
        "stream-lifecycle",
        "stream-abort",
        "stream-start",
        "stream-start",
        "stream-delta",
      ]);
      expect(output.filter((message) => message.type === "stream-delta")).toHaveLength(1);
    }
  });

  test("buffers live init events until replay finishes", () => {
    const pushed: OnChatEvent[] = [];
    const relay = createReplayBufferedStreamMessageRelay((message) => {
      pushed.push(message);
    });

    relay.handleSessionMessage({
      type: "init-start",
      hookPath: "/tmp/project/.mux/init",
      timestamp: 1_000,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "Replayed init output",
      isError: false,
      timestamp: 1_001,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "Live init output",
      isError: false,
      timestamp: 1_002,
    });

    expect(pushed).toEqual([
      {
        type: "init-start",
        hookPath: "/tmp/project/.mux/init",
        timestamp: 1_000,
        replay: true,
      },
      {
        type: "init-output",
        line: "Replayed init output",
        isError: false,
        timestamp: 1_001,
        replay: true,
      },
    ]);

    relay.finishReplay();

    expect(pushed).toEqual([
      {
        type: "init-start",
        hookPath: "/tmp/project/.mux/init",
        timestamp: 1_000,
        replay: true,
      },
      {
        type: "init-output",
        line: "Replayed init output",
        isError: false,
        timestamp: 1_001,
        replay: true,
      },
      {
        type: "init-output",
        line: "Live init output",
        isError: false,
        timestamp: 1_002,
      },
    ]);
  });

  test("keeps buffered init lines with the same text/timestamp when lineNumber differs", () => {
    const pushed: OnChatEvent[] = [];
    const relay = createReplayBufferedStreamMessageRelay((message) => {
      pushed.push(message);
    });

    relay.handleSessionMessage({
      type: "init-start",
      hookPath: "/tmp/project/.mux/init",
      timestamp: 1_000,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "duplicate line",
      isError: false,
      timestamp: 1_001,
      lineNumber: 0,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "duplicate line",
      isError: false,
      timestamp: 1_001,
      lineNumber: 1,
    });

    relay.finishReplay();

    expect(pushed).toEqual([
      {
        type: "init-start",
        hookPath: "/tmp/project/.mux/init",
        timestamp: 1_000,
        replay: true,
      },
      {
        type: "init-output",
        line: "duplicate line",
        isError: false,
        timestamp: 1_001,
        lineNumber: 0,
        replay: true,
      },
      {
        type: "init-output",
        line: "duplicate line",
        isError: false,
        timestamp: 1_001,
        lineNumber: 1,
      },
    ]);
  });

  test("drops buffered init events that replay already covered", () => {
    const pushed: OnChatEvent[] = [];
    const relay = createReplayBufferedStreamMessageRelay((message) => {
      pushed.push(message);
    });

    relay.handleSessionMessage({
      type: "init-start",
      hookPath: "/tmp/project/.mux/init",
      timestamp: 1_000,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "Replayed init output",
      isError: false,
      timestamp: 1_001,
      replay: true,
    });
    relay.handleSessionMessage({
      type: "init-end",
      exitCode: 0,
      timestamp: 1_005,
      replay: true,
    });

    relay.handleSessionMessage({
      type: "init-start",
      hookPath: "/tmp/project/.mux/init",
      timestamp: 1_000,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "Replayed init output",
      isError: false,
      timestamp: 1_001,
    });
    relay.handleSessionMessage({
      type: "init-output",
      line: "Live init tail",
      isError: false,
      timestamp: 1_002,
    });
    relay.handleSessionMessage({
      type: "init-end",
      exitCode: 0,
      timestamp: 1_005,
    });

    relay.finishReplay();

    expect(pushed).toEqual([
      {
        type: "init-start",
        hookPath: "/tmp/project/.mux/init",
        timestamp: 1_000,
        replay: true,
      },
      {
        type: "init-output",
        line: "Replayed init output",
        isError: false,
        timestamp: 1_001,
        replay: true,
      },
      {
        type: "init-end",
        exitCode: 0,
        timestamp: 1_005,
        replay: true,
      },
      {
        type: "init-output",
        line: "Live init tail",
        isError: false,
        timestamp: 1_002,
      },
    ]);
  });

  test("does not deliver the buffered live deltas that the replayed stream took back", () => {
    const pushed: OnChatEvent[] = [];
    const relay = createReplayBufferedStreamMessageRelay((message) => {
      pushed.push(message);
    });
    const live = (
      type: "stream-delta" | "reasoning-delta",
      messageId: string,
      delta: string,
      timestamp: number
    ): WorkspaceChatMessage => ({
      type,
      workspaceId: "workspace",
      messageId,
      delta,
      tokens: 1,
      timestamp,
    });
    const rewind: WorkspaceChatMessage = {
      type: "stream-rewind",
      workspaceId: "workspace",
      messageId: "refused",
      fromTimestamp: 1_000,
      timestamp: 1_100,
    };

    // A model refuses and the turn hops to a fallback while a reconnect is still loading history.
    relay.handleSessionMessage(live("stream-delta", "refused", "before the window", 999));
    relay.handleSessionMessage(live("reasoning-delta", "refused", "refused thought", 1_000));
    relay.handleSessionMessage(live("stream-delta", "refused", "refused text", 1_099));
    relay.handleSessionMessage(live("stream-delta", "other", "another message", 1_050));
    relay.handleSessionMessage(rewind);
    relay.handleSessionMessage(live("stream-delta", "refused", "fallback answer", 1_100));
    // The replay then snapshots the stream as the hop left it: the refused parts are gone.
    relay.handleSessionMessage({
      type: "stream-start",
      workspaceId: "workspace",
      messageId: "refused",
      model: "model",
      historySequence: 1,
      startTime: 900,
      replay: true,
    });
    relay.handleSessionMessage({ ...rewind, replay: true });
    relay.finishReplay();

    expect(
      pushed.flatMap((message) =>
        message.type === "stream-delta" || message.type === "reasoning-delta" ? [message.delta] : []
      )
    ).toEqual(["before the window", "another message", "fallback answer"]);
  });
});
