/**
 * A provider's HTTP 413 (request_too_large) is about bytes, so an identical retry fails the same
 * way. AgentSession retries it once, with older tool attachments dropped, and then stops.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import type { StreamEndEvent } from "@/common/types/stream";
import { Ok } from "@/common/types/result";
import { calculateBackoffDelay } from "@/common/utils/messages/retryState";
import { createAgentSessionHarness, createTestStreamManager } from "./agentSession.testHarness";
import { makeTestEffectRunner } from "./di/testEffectRunner";

const options = { model: "anthropic:claude-sonnet-4-5", agentId: "exec" };

type Outcome = "too-large" | "ok";

async function sessionWithOutcomes(workspaceId: string, outcomes: Outcome[]) {
  const clock = makeTestEffectRunner();
  const requests: Array<{ dropToolMedia?: boolean }> = [];
  const started = Array.from({ length: outcomes.length + 1 }, () => Promise.withResolvers<void>());
  const h = await createAgentSessionHarness({
    workspaceId,
    captureEvents: true,
    streamManager: createTestStreamManager(undefined, clock.runner),
    aiServiceOverrides: {
      streamMessage: (request: { dropToolMedia?: boolean }) => {
        requests.push({ dropToolMedia: request.dropToolMedia });
        started[requests.length - 1]?.resolve();
        const messageId = `assistant-${requests.length}`;
        const outcome = outcomes[requests.length - 1] ?? "too-large";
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
              outcome === "ok"
                ? { status: "completed" as const, streamEnd }
                : {
                    status: "failed" as const,
                    streamError: {
                      messageId,
                      error: "Request Entity Too Large",
                      errorType: "request_too_large" as const,
                    },
                  }
            ),
          })
        );
      },
    },
  });
  return {
    ...h,
    clock,
    requests,
    /** Advances past the first retry's backoff and settles the request it sends. */
    async runRetry() {
      await clock.adjust(calculateBackoffDelay(1));
      await started[requests.length]?.promise;
      await h.session.waitForIdle();
    },
    async cleanup() {
      await h.session.dispose();
      await h.cleanup();
      await clock.dispose();
    },
  };
}

test("a request too large retries once without older tool media, then stops", async () => {
  const workspaceId = "request-too-large-once";
  const h = await sessionWithOutcomes(workspaceId, ["too-large", "too-large"]);
  try {
    expect((await h.session.sendMessage("hello", options)).success).toBe(true);
    await h.session.waitForIdle();
    expect(h.session.hasPendingAutoRetry()).toBe(true);

    await h.runRetry();
    expect(h.requests).toEqual([{ dropToolMedia: undefined }, { dropToolMedia: true }]);
    expect(h.session.hasPendingAutoRetry()).toBe(false);
    expect(h.events).toContainEqual({
      type: "auto-retry-abandoned",
      reason: "request_too_large",
    });

    // The incident retried the same request every 60 s for hours.
    await h.clock.adjust(60 * 60_000);
    await h.session.waitForIdle();
    expect(h.requests).toHaveLength(2);

    // Nor does a restart start the episode again.
    const preference = path.join(h.config.sessionsDir, workspaceId, "auto-retry-preference.json");
    expect(JSON.parse(await fs.readFile(preference, "utf-8"))).toMatchObject({
      startupAutoRetryAbandon: { reason: "request_too_large" },
    });
    await h.session.dispose();
    const restarted = await createAgentSessionHarness({
      workspaceId,
      config: h.config,
      historyService: h.historyService,
      aiService: h.aiService,
      initStateManager: h.initStateManager,
      backgroundProcessManager: h.backgroundProcessManager,
      captureEvents: true,
    });
    try {
      await restarted.session.ensureStartupAutoRetryCheck();
      expect(restarted.session.hasPendingAutoRetry()).toBe(false);
      expect(restarted.events).toContainEqual({
        type: "auto-retry-abandoned",
        reason: "request_too_large",
      });
    } finally {
      await restarted.session.dispose();
    }
  } finally {
    await h.cleanup();
  }
});

test("a turn that succeeds after the shrunk retry sends tool media normally again", async () => {
  const h = await sessionWithOutcomes("request-too-large-recovered", ["too-large", "ok", "ok"]);
  try {
    expect((await h.session.sendMessage("hello", options)).success).toBe(true);
    await h.session.waitForIdle();
    await h.runRetry();
    expect((await h.session.sendMessage("next", options)).success).toBe(true);
    await h.session.waitForIdle();
    expect(h.requests.map((request) => request.dropToolMedia)).toEqual([
      undefined,
      true,
      undefined,
    ]);
  } finally {
    await h.cleanup();
  }
});
