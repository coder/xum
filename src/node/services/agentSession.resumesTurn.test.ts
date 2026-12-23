/**
 * StreamMessageOptions.resumesTurn tells the request builder whether the rows a request ends with
 * already went out: only a new message's own first request starts new rows. A retry and a resume
 * send rows that went out before, so a new MCP Apps context goes after them (decision 10 of
 * src/node/services/requestPrefixParity.tear.test.ts). sentRowAtMs is set for the same requests: a
 * used-up work budget ends on a new message, not on a retry of one.
 */
import { expect, test } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";
import { Ok } from "@/common/types/result";
import { calculateBackoffDelay } from "@/common/utils/messages/retryState";
import { createAgentSessionHarness, createTestStreamManager } from "./agentSession.testHarness";
import { makeTestEffectRunner } from "./di/testEffectRunner";

const options = { model: "anthropic:claude-sonnet-4-5", agentId: "exec" };

test("only a new message's first request is not a resume", async () => {
  const workspaceId = "resumes-turn";
  const clock = makeTestEffectRunner();
  const requests: Array<boolean | undefined> = [];
  const newRows: boolean[] = [];
  const outcomes = ["network", "ok", "ok", "ok"] as const;
  const started = Array.from({ length: outcomes.length + 1 }, () => Promise.withResolvers<void>());
  const h = await createAgentSessionHarness({
    workspaceId,
    streamManager: createTestStreamManager(undefined, clock.runner),
    aiServiceOverrides: {
      streamMessage: (request: { resumesTurn?: boolean; sentRowAtMs?: number }) => {
        requests.push(request.resumesTurn);
        newRows.push(request.sentRowAtMs !== undefined);
        started[requests.length - 1]?.resolve();
        const messageId = `assistant-${requests.length}`;
        const streamEnd: StreamEndEvent = {
          type: "stream-end",
          workspaceId,
          messageId,
          metadata: { model: options.model },
          parts: [{ type: "text", text: "done" }],
        };
        return Promise.resolve(
          Ok({
            messageId,
            completion: Promise.resolve(
              outcomes[requests.length - 1] === "ok"
                ? { status: "completed" as const, streamEnd }
                : {
                    status: "failed" as const,
                    streamError: {
                      messageId,
                      error: "socket hang up",
                      errorType: "network" as const,
                    },
                  }
            ),
          })
        );
      },
    },
  });
  try {
    expect((await h.session.sendMessage("hello", options)).success).toBe(true);
    await h.session.waitForIdle();
    expect(h.session.hasPendingAutoRetry()).toBe(true);
    // The automatic retry resends the row the failed request sent.
    await clock.adjust(calculateBackoffDelay(1));
    await started[1].promise;
    await h.session.waitForIdle();
    expect((await h.session.sendMessage("next", options)).success).toBe(true);
    await h.session.waitForIdle();
    // A manual resume continues the rows that went out.
    expect((await h.session.resumeStream(options)).success).toBe(true);
    await h.session.waitForIdle();
    expect(requests).toEqual([false, true, false, true]);
    expect(newRows).toEqual([true, false, true, false]);
  } finally {
    await h.session.dispose();
    await h.cleanup();
    await clock.dispose();
  }
});
