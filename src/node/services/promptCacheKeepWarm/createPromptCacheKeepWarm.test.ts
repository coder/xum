import { describe, expect, test } from "bun:test";
import type { HeartbeatContextMode } from "./policy";
import {
  canPricePromptCache,
  createPromptCacheKeepWarm,
  priceCacheUsage,
  readWakeSignals,
  type PromptCacheKeepWarmHost,
} from "./createPromptCacheKeepWarm";

const OPUS = "anthropic:claude-opus-5-5";
const NONE = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
};

function host(overrides: Partial<PromptCacheKeepWarmHost> = {}): PromptCacheKeepWarmHost {
  return {
    isEnabled: () => true,
    isTurnInProgress: () => false,
    hasTaskOwnedWork: () => Promise.resolve(false),
    armedMonitorCount: () => 0,
    msUntilNextHeartbeat: () => null,
    heartbeatContextMode: () => undefined,
    recordUsage: () => Promise.resolve(),
    ...overrides,
  };
}

describe("priceCacheUsage", () => {
  test("bills a refresh at the read price plus the uncached tail (the recorded exchange's usage)", () => {
    // Opus 5.5 list prices: read $0.20/M, input $4/M.
    expect(priceCacheUsage(OPUS, { ...NONE, inputTokens: 4, cacheReadTokens: 14_044 })).toBe(
      14_044 * 200 + 4 * 4000
    );
  });

  test("bills a 1h write at twice the input price and a 5m write at the 5m write price", () => {
    expect(priceCacheUsage(OPUS, { ...NONE, cacheWriteTokens: 10, cacheWrite1hTokens: 10 })).toBe(
      10 * 8000
    );
    expect(priceCacheUsage(OPUS, { ...NONE, cacheWriteTokens: 10 })).toBe(10 * 5000);
  });

  test("an unpriced model gives NaN, which no budget comparison accepts", () => {
    expect(canPricePromptCache("anthropic:not-a-model")).toBe(false);
    expect(canPricePromptCache(OPUS)).toBe(true);
    const cost = priceCacheUsage("anthropic:not-a-model", { ...NONE, cacheReadTokens: 100 });
    expect(cost <= cost).toBe(false);
  });
});

describe("readWakeSignals", () => {
  test("reports every pending wake, the heartbeat at its absolute time", async () => {
    const signals = await readWakeSignals(
      host({
        isTurnInProgress: () => true,
        hasTaskOwnedWork: () => Promise.resolve(true),
        armedMonitorCount: () => 2,
        msUntilNextHeartbeat: () => 60_000,
        heartbeatContextMode: () => "compact" as HeartbeatContextMode,
      }),
      "ws",
      1_000
    );
    expect(signals).toEqual({
      turnInProgress: true,
      taskOwnedWork: true,
      armedMonitors: 2,
      heartbeat: { atMs: 61_000, contextMode: "compact" },
    });
  });

  test("a heartbeat without a context mode is a normal one", async () => {
    const signals = await readWakeSignals(host({ msUntilNextHeartbeat: () => 0 }), "ws", 5);
    expect(signals.heartbeat).toEqual({ atMs: 5, contextMode: "normal" });
  });

  test("nothing is pending while the experiment is off, even with a turn running", async () => {
    const signals = await readWakeSignals(
      host({ isEnabled: () => false, isTurnInProgress: () => true, armedMonitorCount: () => 1 }),
      "ws",
      0
    );
    expect(signals).toEqual({
      turnInProgress: false,
      taskOwnedWork: false,
      armedMonitors: 0,
      heartbeat: null,
    });
  });

  test("a failed lookup reports nothing pending instead of throwing", async () => {
    const signals = await readWakeSignals(
      host({
        isTurnInProgress: () => true,
        hasTaskOwnedWork: () => Promise.reject(new Error("config read failed")),
      }),
      "ws",
      0
    );
    expect(signals).toEqual({
      turnInProgress: false,
      taskOwnedWork: false,
      armedMonitors: 0,
      heartbeat: null,
    });
  });

  test("a failed experiment lookup reports nothing pending instead of throwing", async () => {
    const signals = await readWakeSignals(
      host({
        isTurnInProgress: () => true,
        isEnabled: () => {
          throw new Error("config read failed");
        },
      }),
      "ws",
      0
    );
    expect(signals).toEqual({
      turnInProgress: false,
      taskOwnedWork: false,
      armedMonitors: 0,
      heartbeat: null,
    });
  });
});

describe("createPromptCacheKeepWarm", () => {
  test("a refresh's usage reaches recordUsage in the AI SDK shape, cache reads and writes counted as input, and a failed write is not thrown", async () => {
    const recorded: unknown[] = [];
    let timer: (() => void) | undefined;
    let now = 0;
    const keepWarm = createPromptCacheKeepWarm(
      host({
        clock: {
          nowMs: () => now,
          setTimer: (fn) => {
            timer = fn;
            return () => (timer = undefined);
          },
        },
        isTurnInProgress: () => true,
        recordUsage: (...args) => {
          recorded.push(args);
          return Promise.reject(new Error("disk full"));
        },
      })
    );
    const replies = [
      new Response(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 } } })}\n\n`,
        { status: 200 }
      ),
      new Response(
        JSON.stringify({
          usage: {
            input_tokens: 4,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 7,
            output_tokens: 0,
          },
        }),
        {
          status: 200,
        }
      ),
    ];
    const network = Object.assign(() => Promise.resolve(replies.shift()!), {
      preconnect: () => undefined,
    }) as unknown as typeof fetch;
    const fetchFn = keepWarm.wrapFetch(network, {
      workspaceId: "ws",
      route: "anthropic",
      modelString: OPUS,
      scope: { skip: false },
      ttl: () => "5m",
      refreshFetch: network,
    });
    const response = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 10,
        stream: true,
        messages: [],
      }),
    });
    await response.text();
    now = 270_000;
    timer?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recorded).toEqual([
      [
        "ws",
        OPUS,
        {
          inputTokens: 111,
          outputTokens: 0,
          inputTokenDetails: { noCacheTokens: 4, cacheReadTokens: 100, cacheWriteTokens: 7 },
        },
        { anthropic: { cacheCreationInputTokens: 7, cacheCreation1hInputTokens: 0 } },
      ],
    ]);
  });
});
