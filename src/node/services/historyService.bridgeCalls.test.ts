import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
import { createMuxMessage } from "@/common/types/message";
import { bashCallKey } from "@/common/utils/tools/bridgeCalls";
import {
  BRIDGE_CALL_LOG_FILE,
  BridgeCallLog,
  readBridgeCalls,
} from "./xumToolBridge/bridgeCallLog";
import { createTestHistoryService } from "./testHistoryService";

// The `xum tool` calls of a bash call live in the side log (bash-only experiment); a truncation
// that removes the bash call's message removes its calls too, and keeps the others.

const ws = "bridge-ws";

describe("truncation and the bridge call log", () => {
  let store: Awaited<ReturnType<typeof createTestHistoryService>>;
  beforeEach(async () => {
    store = await createTestHistoryService();
    for (const [id, role] of [
      ["m0", "user"],
      ["m1", "assistant"],
      ["m2", "user"],
      ["m3", "assistant"],
    ] as const) {
      expect(
        (await store.historyService.appendToHistory(ws, createMuxMessage(id, role, id))).success
      ).toBe(true);
    }
    const log = new BridgeCallLog({ sessionsDir: store.config.sessionsDir });
    // "m4" is the message a bash call still streams: no history row holds it yet.
    for (const messageId of ["m1", "m3", "m4"]) {
      await log.end(
        {
          workspaceId: ws,
          callId: `call-${messageId}`,
          messageId,
          parentToolCallId: "bash",
          toolName: "todo_write",
        },
        { input: {}, output: { success: true }, ui_only: null, ok: true }
      );
    }
  });
  afterEach(async () => {
    await store.cleanup();
  });

  const callIds = async () =>
    (await readBridgeCalls(path.join(store.config.sessionsDir, ws))).map((call) => call.callId);

  test("an edit truncation drops the calls of the messages it removes", async () => {
    expect((await store.historyService.truncateAfterMessage(ws, "m2")).success).toBe(true);

    expect(await callIds()).toEqual(["call-m1", "call-m4"]);
  });

  test("a full truncation drops the calls of every row it removes", async () => {
    expect((await store.historyService.truncateHistory(ws, 1.0)).success).toBe(true);

    expect(await callIds()).toEqual(["call-m4"]);
  });

  // The user's Clear: nothing of the cleared chat stays on disk, a streaming call's rows included.
  test("a user Clear drops every call", async () => {
    expect(
      await store.historyService.clearCompactionHistoryUnderHistoryLock(
        ws,
        1,
        () => true,
        () => Promise.resolve(),
        () => undefined
      )
    ).toBe(true);

    expect(await callIds()).toEqual([]);
  });

  test("readBridgedCalls gives each bash call its calls; an unreadable log gives none", async () => {
    const bridged = await store.historyService.readBridgedCalls(ws);
    expect(bridged.get(bashCallKey("m1", "bash"))?.map((call) => call.toolCallId)).toEqual([
      "call-m1",
    ]);
    expect(bridged.get(bashCallKey("m3", "bash"))?.map((call) => call.toolName)).toEqual([
      "todo_write",
    ]);

    const logFile = path.join(store.config.sessionsDir, ws, BRIDGE_CALL_LOG_FILE);
    await fs.rm(logFile);
    await fs.mkdir(logFile);
    expect((await store.historyService.readBridgedCalls(ws)).size).toBe(0);
  });
});
