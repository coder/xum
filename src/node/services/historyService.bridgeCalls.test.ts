import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "path";
import { createMuxMessage } from "@/common/types/message";
import {
  BRIDGE_OPEN_CALLS_DIR,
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
    const log = new BridgeCallLog({
      sessionsDir: store.config.sessionsDir,
      openCallsDir: path.join(store.config.rootDir, BRIDGE_OPEN_CALLS_DIR),
    });
    for (const messageId of ["m1", "m3"]) {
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

    expect(await callIds()).toEqual(["call-m1"]);
  });

  test("a full clear drops every call", async () => {
    expect((await store.historyService.truncateHistory(ws, 1.0)).success).toBe(true);

    expect(await callIds()).toEqual([]);
  });
});
