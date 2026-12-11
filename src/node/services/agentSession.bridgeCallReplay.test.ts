/**
 * Bash-only: a bridged `xum tool` call has no transcript row, so a replay sends the side-log
 * records of the messages it replays, before caught-up, for the UI to show and to derive state
 * from. A record whose message the replay does not send stays home.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, mock } from "bun:test";

import {
  isBridgeCallEvent,
  isCaughtUpMessage,
  isMuxMessage,
  type OnChatMode,
  type WorkspaceChatMessage,
} from "@/common/orpc/types";
import { createMuxMessage } from "@/common/types/message";
import {
  BRIDGE_CALL_LOG_FILE,
  BRIDGE_OPEN_CALLS_DIR,
  BridgeCallLog,
  type BridgeCallKey,
} from "@/node/services/xumToolBridge/bridgeCallLog";

import { createAgentSessionHarness, type AgentSessionHarness } from "./agentSession.testHarness";

const workspaceId = "ws-bridge-call-replay";

function key(callId: string, messageId: string): BridgeCallKey {
  return { workspaceId, callId, messageId, parentToolCallId: "bash-1", toolName: "todo_write" };
}

async function replay(h: AgentSessionHarness, mode?: OnChatMode): Promise<WorkspaceChatMessage[]> {
  const events: WorkspaceChatMessage[] = [];
  await h.session.replayHistory(({ message }) => {
    events.push(message);
  }, mode);
  return events;
}

describe("replayHistory bridge calls", () => {
  let harness: AgentSessionHarness | undefined;
  afterEach(async () => {
    await harness?.session.dispose();
    await harness?.cleanup();
    harness = undefined;
    mock.restore();
  });

  async function setup(): Promise<AgentSessionHarness> {
    const h = await createAgentSessionHarness({
      workspaceId,
      aiServiceOverrides: {
        getStreamInfo: mock(() => undefined),
        replayStream: mock(() => Promise.resolve()),
      },
      initStateManagerOverrides: { replayInit: mock(() => Promise.resolve()) },
    });
    harness = h;
    const appended = await h.historyService.appendManyToHistory(workspaceId, [
      createMuxMessage("u1", "user", "plan it"),
      createMuxMessage("a1", "assistant", "ran bash"),
      createMuxMessage("u2", "user", "again"),
      createMuxMessage("a2", "assistant", "ran bash again"),
    ]);
    expect(appended.success).toBe(true);
    const log = new BridgeCallLog({
      sessionsDir: h.config.sessionsDir,
      openCallsDir: path.join(h.config.rootDir, BRIDGE_OPEN_CALLS_DIR),
    });
    const body = { input: { todos: [] }, output: { success: true }, ui_only: null, ok: true };
    await log.end(key("call-a1", "a1"), body);
    await log.end(key("call-a2", "a2"), body);
    // A call whose message a truncation removed but whose row the log still holds.
    await log.end(key("call-gone", "gone"), body);
    return h;
  }

  it("sends the records of the replayed rows after them and before caught-up (full)", async () => {
    const h = await setup();
    const events = await replay(h, { type: "full" });
    const bridged = events.filter(isBridgeCallEvent);
    expect(bridged.map((event) => [event.call.callId, event.replay])).toEqual([
      ["call-a1", true],
      ["call-a2", true],
    ]);
    expect(bridged[0].call.result?.output).toEqual({ success: true });
    const lastRow = events.findLastIndex(isMuxMessage);
    const caughtUp = events.findIndex(isCaughtUpMessage);
    for (const event of bridged) {
      const index = events.indexOf(event);
      expect(index).toBeGreaterThan(lastRow);
      expect(index).toBeLessThan(caughtUp);
    }
  });

  it("sends only the records of the rows a since replay sends", async () => {
    const h = await setup();
    // The cursor a full replay hands out anchors at the newest row, a2.
    const history = (await replay(h, { type: "full" })).find(isCaughtUpMessage)?.cursor?.history;
    if (history === undefined) throw new Error("Expected a history cursor");
    const events = await replay(h, { type: "since", cursor: { history } });
    expect(events.find(isCaughtUpMessage)?.replay).toBe("since");
    expect(events.filter(isMuxMessage).map((row) => row.id)).toEqual(["a2"]);
    expect(events.filter(isBridgeCallEvent).map((event) => event.call.callId)).toEqual(["call-a2"]);
  });

  it("sends no records for a live subscription", async () => {
    const h = await setup();
    const events = await replay(h, { type: "live" });
    expect(events.filter(isBridgeCallEvent)).toHaveLength(0);
  });

  it("completes the replay without records when the side log cannot be read", async () => {
    const h = await setup();
    const logFile = path.join(h.config.sessionsDir, workspaceId, BRIDGE_CALL_LOG_FILE);
    await fs.rm(logFile);
    // A folder where the file belongs: the read fails with EISDIR, not ENOENT.
    await fs.mkdir(logFile);
    const events = await replay(h, { type: "full" });
    expect(events.filter(isBridgeCallEvent)).toHaveLength(0);
    expect(events.filter(isMuxMessage)).toHaveLength(4);
    expect(events.find(isCaughtUpMessage)?.historyReplayStatus).toBe("complete");
  });
});
