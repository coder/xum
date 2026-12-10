/**
 * The keep-warm as the provider model factory wires it: the capture sees the chat request the
 * AI SDK streams through the real Anthropic wire, a refresh goes through the same fetch and moves
 * the prefix monitor's baseline, and with `cacheKeepWarm` false nothing is captured or refreshed.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { streamText, type LanguageModel } from "ai";
import type { TimelineEventDraft } from "@/common/orpc/schemas/timeline";
import { Config, ProvidersConfigStore, type ProvidersConfig } from "@/node/config";
import {
  ProviderModelFactory,
  type OauthServiceBindings,
} from "@/node/services/providerModelFactory";
import { ProviderService } from "@/node/services/providerService";
import type { HostClock } from "@/node/utils/hostClock";
import { createPromptCacheKeepWarm, isPromptCacheKeepWarmOn } from "./createPromptCacheKeepWarm";

const T0 = Date.UTC(2026, 11, 8, 9, 0, 0);
const OPUS = "anthropic:claude-opus-5-5";

const STREAM = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 0,
        output_tokens: 1,
      },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  },
  { type: "message_stop" },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A base fetch that records each request: chat requests get the stream, refreshes JSON. */
function network(sent: Sent[]): typeof fetch {
  return Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    const url = input instanceof Request ? input.url : input.toString();
    sent.push({ url, headers: new Headers(init?.headers), body });
    return Promise.resolve(replyTo(body));
  }, fetch) as typeof fetch;
}

function replyTo(body: Record<string, unknown>): Response {
  if (body.stream === true) {
    return new Response(STREAM, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  const usage = { input_tokens: 4, cache_read_input_tokens: 2000, output_tokens: 0 };
  return new Response(
    JSON.stringify({ type: "message", content: [], stop_reason: "max_tokens", usage }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    }
  );
}

function manualClock() {
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  let now = T0;
  const clock: HostClock = {
    nowMs: () => now,
    setTimer: (fn, ms) => {
      const timer = { at: now + ms, fn, live: true };
      timers.push(timer);
      return () => (timer.live = false);
    },
  };
  return {
    clock,
    live: () => timers.filter((t) => t.live),
    /** Moves to the next live timer and runs it, with the system clock at the same time. */
    async fireNext() {
      const timer = timers.filter((t) => t.live).sort((a, b) => a.at - b.at)[0];
      timer.live = false;
      now = timer.at;
      setSystemTime(new Date(now));
      timer.fn();
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

interface FactorySetup {
  /** The model's providers config snapshot sets `anthropic.cacheKeepWarm` (absent: unset). */
  cacheKeepWarm?: boolean;
  /** "absent": no OAuth bindings at all; "unbound": bindings without keep-warm. */
  oauth?: "absent" | "unbound";
  /** False: the model is built outside a chat turn (no prompt-cache scope). */
  scoped?: boolean;
}

async function withFactory(
  setup: FactorySetup,
  run: (args: {
    factory: ProviderModelFactory;
    /** providers.jsonc as saved: the setting a refresh reads when it comes due. */
    store: ProvidersConfigStore;
    timers: ReturnType<typeof manualClock>;
    recorded: TimelineEventDraft[];
    spend: unknown[];
    model: (sent: Sent[]) => Promise<{ model: LanguageModel; markCompaction: () => void }>;
  }) => Promise<void>
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keep-warm-wiring-"));
  try {
    const config = new Config(tmpDir);
    const store = new ProvidersConfigStore(config.rootDir);
    const oauth: OauthServiceBindings | undefined = setup.oauth === "absent" ? undefined : {};
    const factory = new ProviderModelFactory(
      config,
      new ProviderService(config, store),
      oauth,
      undefined,
      store
    );
    const timers = manualClock();
    const spend: unknown[] = [];
    const service = createPromptCacheKeepWarm({
      clock: timers.clock,
      // As the desktop layer wires it: the saved setting, read when a refresh comes due.
      isEnabled: () => isPromptCacheKeepWarmOn(store.loadProvidersConfig()),
      isTurnInProgress: () => true,
      hasTaskOwnedWork: () => Promise.resolve(false),
      armedMonitorCount: () => 0,
      msUntilNextHeartbeat: () => null,
      heartbeatContextMode: () => undefined,
      recordUsage: (...args) => {
        spend.push(args);
        return Promise.resolve();
      },
    });
    if (oauth != null && setup.oauth !== "unbound") {
      oauth.promptCacheKeepWarm = service;
    }
    const recorded: TimelineEventDraft[] = [];
    const recorder = {
      record: (_workspaceId: string, draft: TimelineEventDraft) => void recorded.push(draft),
      closeWorkspace: () => Promise.resolve(),
      reopenWorkspace: () => undefined,
    };
    await run({
      factory,
      store,
      timers,
      recorded,
      spend,
      model: async (sent) => {
        const scope = factory.createPromptCacheTurnScope("ws", recorder);
        const result = await factory.createModel(
          OPUS,
          {},
          {
            ...(setup.scoped === false ? {} : { promptCacheScope: scope }),
            providersConfig: {
              anthropic: {
                apiKey: "test-key",
                baseURL: "https://proxy.example.com/v1",
                fetch: network(sent),
                cacheKeepWarm: setup.cacheKeepWarm,
              },
            } as unknown as ProvidersConfig,
          }
        );
        if (!result.success) throw new Error("expected an Anthropic model");
        return { model: result.data, markCompaction: () => scope.markCompaction() };
      },
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function chat(model: LanguageModel, text: string) {
  const result = streamText({ model, messages: [{ role: "user", content: text }], maxRetries: 0 });
  await result.consumeStream();
}

describe("prompt-cache keep-warm wiring", () => {
  afterEach(() => setSystemTime());

  it("refreshes the streamed chat request through the same fetch, as sent but max_tokens 0 and stream false", async () => {
    setSystemTime(new Date(T0));
    await withFactory({}, async ({ timers, spend, model }) => {
      const sent: Sent[] = [];
      await chat((await model(sent)).model, "hello");
      expect(sent).toHaveLength(1);
      expect(timers.live().map((t) => t.at - T0)).toEqual([270_000]);
      await timers.fireNext();
      expect(sent).toHaveLength(2);
      const [request, refresh] = sent;
      expect(refresh.url).toBe(request.url);
      expect(refresh.body).toEqual({ ...request.body, max_tokens: 0, stream: false });
      expect(refresh.headers.get("x-api-key")).toBe("test-key");
      expect(spend).toHaveLength(1);
    });
  });

  it("captures nothing while cacheKeepWarm is false", async () => {
    setSystemTime(new Date(T0));
    await withFactory({ cacheKeepWarm: false }, async ({ timers, model }) => {
      const sent: Sent[] = [];
      await chat((await model(sent)).model, "hello");
      expect(sent).toHaveLength(1);
      expect(timers.live()).toEqual([]);
    });
  });

  it("turning keep-warm off during a wait stops the refresh that comes due", async () => {
    setSystemTime(new Date(T0));
    await withFactory({}, async ({ store, timers, spend, model }) => {
      const sent: Sent[] = [];
      await chat((await model(sent)).model, "hello");
      expect(timers.live()).toHaveLength(1);
      store.saveProvidersConfig({ anthropic: { cacheKeepWarm: false } });
      await timers.fireNext();
      expect(sent).toHaveLength(1);
      expect(spend).toEqual([]);
    });
  });

  it("a request outside a chat turn is never captured", async () => {
    setSystemTime(new Date(T0));
    await withFactory({ scoped: false }, async ({ timers, model }) => {
      const sent: Sent[] = [];
      await chat((await model(sent)).model, "a title for this chat");
      expect(sent).toHaveLength(1);
      expect(timers.live()).toEqual([]);
    });
  });

  for (const oauth of ["absent", "unbound"] as const) {
    it(`with ${oauth} keep-warm bindings, chat and compaction work and nothing is captured`, async () => {
      setSystemTime(new Date(T0));
      await withFactory({ oauth }, async ({ timers, model }) => {
        const sent: Sent[] = [];
        const built = await model(sent);
        await chat(built.model, "hello");
        built.markCompaction();
        expect(sent).toHaveLength(1);
        expect(timers.live()).toEqual([]);
      });
    });
  }

  it("a compaction drops the prefix before its refresh is due", async () => {
    setSystemTime(new Date(T0));
    await withFactory({}, async ({ timers, model }) => {
      const sent: Sent[] = [];
      const first = await model(sent);
      await chat(first.model, "hello");
      first.markCompaction();
      expect(timers.live()).toEqual([]);
      expect(sent).toHaveLength(1);
    });
  });

  it("a refresh moves the prefix monitor's baseline, so a break after the first TTL is still reported", async () => {
    setSystemTime(new Date(T0));
    await withFactory({}, async ({ timers, recorded, model }) => {
      const sent: Sent[] = [];
      await chat((await model(sent)).model, "hello");
      await timers.fireNext();
      // 6 minutes after the first request, 90 seconds after the refresh: the entry is alive.
      setSystemTime(new Date(T0 + 360_000));
      await chat((await model(sent)).model, "a rewritten prompt");
      expect(recorded.map((event) => event.kind)).toEqual(["cache.prefix_break"]);
    });
  });
});
