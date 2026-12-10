/**
 * A refused or lost chat request hands its capture back while a refresh of that capture is
 * underway. The keep-warm oracle drives this while the refresh is on the wire; these two cases it
 * cannot reach, because its driver answers a chat request at the instant it starts and the wake
 * lookup at once. In Xum a request is out for seconds, and the lookup awaits TaskService.
 */
import { describe, expect, test } from "bun:test";
import type { HostClock } from "@/node/utils/hostClock";
import type { WakeSignals } from "./policy";
import { PromptCacheKeepWarm } from "./promptCacheKeepWarm";

const T0 = Date.UTC(2026, 11, 8, 9, 0, 0);
/** A 5m entry's refresh comes due 30 s before it expires. */
const DUE_MS = 270_000;
const URL = "https://api.anthropic.com/v1/messages";
const TURN: WakeSignals = {
  turnInProgress: true,
  taskOwnedWork: false,
  armedMonitors: 0,
  heartbeat: null,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

function chatReply(): Response {
  const usage = { input_tokens: 4, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0 };
  const start = { type: "message_start", message: { usage } };
  return new Response(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function refreshReply(): Response {
  const usage = { input_tokens: 4, cache_read_input_tokens: 2000, output_tokens: 0 };
  return new Response(JSON.stringify({ stop_reason: "max_tokens", content: [], usage }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** One workspace's Opus wire on a manual clock, with every network answer held until given. */
function setup(wakeSignals: () => Promise<WakeSignals>) {
  let now = T0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const clock: HostClock = {
    nowMs: () => now,
    setTimer: (fn, ms) => {
      const timer = { at: now + Math.max(0, ms), fn, live: true };
      timers.push(timer);
      return () => (timer.live = false);
    },
  };
  const calls: Array<{ refresh: boolean; answer: Deferred<Response> }> = [];
  const inner = Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { max_tokens: number };
    const answer = deferred<Response>();
    calls.push({ refresh: body.max_tokens === 0, answer });
    return answer.promise;
  }, fetch) as typeof fetch;
  const keepWarm = new PromptCacheKeepWarm({
    clock,
    wakeSignals,
    priceUsage: (_model, usage) => usage.cacheReadTokens * 200 + usage.cacheWriteTokens * 5000,
    recordSpend: () => undefined,
  });
  const send = keepWarm.wrapFetch(inner, {
    workspaceId: "ws",
    route: "anthropic",
    modelString: "anthropic:claude-opus-5-5",
    scope: { skip: false },
    ttl: () => "5m",
    refreshFetch: inner,
  });
  return {
    calls,
    refreshes: () => calls.filter((call) => call.refresh).length,
    /** Starts a chat request; its answer is the call it adds. */
    request: () =>
      send(URL, {
        method: "POST",
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1000, stream: true }),
      }),
    /** Moves the clock to `t`, running each timer due by then. */
    async advanceTo(t: number) {
      for (;;) {
        const timer = timers.filter((x) => x.live && x.at <= t).sort((a, b) => a.at - b.at)[0];
        if (timer === undefined) break;
        timer.live = false;
        now = Math.max(now, timer.at);
        timer.fn();
        await flush();
      }
      now = Math.max(now, t);
    },
  };
}

describe("a refused or lost request while a refresh is underway", () => {
  test("lost during the wake lookup: one refresh leaves, not two", async () => {
    const lookups: Array<Deferred<WakeSignals>> = [];
    const ws = setup(() => {
      const lookup = deferred<WakeSignals>();
      lookups.push(lookup);
      return lookup.promise;
    });
    const first = ws.request();
    ws.calls[0].answer.resolve(chatReply());
    await (await first).text();

    // The refresh comes due and reads the wake signals; a request is lost meanwhile.
    await ws.advanceTo(T0 + DUE_MS);
    expect(lookups).toHaveLength(1);
    const lost = ws.request();
    ws.calls[1].answer.reject(new TypeError("fetch failed"));
    expect(await lost.catch((error: unknown) => error)).toBeInstanceOf(TypeError);
    await ws.advanceTo(T0 + DUE_MS);
    for (const lookup of lookups) lookup.resolve(TURN);
    await flush();

    expect(ws.refreshes()).toBe(1);
  });

  test("refused after the refresh's reply: the refresh's read keeps the entry", async () => {
    const ws = setup(() => Promise.resolve(TURN));
    const first = ws.request();
    ws.calls[0].answer.resolve(chatReply());
    await (await first).text();
    await ws.advanceTo(T0 + DUE_MS);
    expect(ws.refreshes()).toBe(1);

    // A request goes out; the refresh's reply lands; then Anthropic refuses the request.
    await ws.advanceTo(T0 + DUE_MS + 1000);
    const refused = ws.request();
    ws.calls[1].answer.resolve(refreshReply());
    await flush();
    ws.calls[2].answer.resolve(new Response('{"type":"error"}', { status: 529 }));
    await (await refused).text();
    await ws.advanceTo(T0 + DUE_MS + 1000);
    expect(ws.refreshes()).toBe(1);

    // The next refresh is due one TTL less the margin after the first one started.
    await ws.advanceTo(T0 + 2 * DUE_MS - 1);
    expect(ws.refreshes()).toBe(1);
    await ws.advanceTo(T0 + 2 * DUE_MS);
    expect(ws.refreshes()).toBe(2);
  });
});
