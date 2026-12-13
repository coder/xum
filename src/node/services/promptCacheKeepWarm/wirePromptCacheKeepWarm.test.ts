/**
 * The keep-warm in the headless graph `xum run` builds (createCoreServices, then
 * wirePromptCacheKeepWarm): while a tool runs inside the run's turn, the turn's Anthropic
 * request is refreshed before its cache entry expires, the refresh is billed to the session the
 * run sums its cost from, and once the turn ends or the setting is off nothing more is sent.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { streamText } from "ai";
import type { WorkspaceChatMessage } from "@/common/orpc/types";
import type { ProvidersConfig } from "@/common/config/schemas/providersConfig";
import { createConfigStores, type ConfigStores } from "@/node/config";
import type { AgentSession } from "@/node/services/agentSession";
import { createCoreServices, type CoreServicesRoot } from "@/node/services/coreServicesRoot";
import { closeScopeBounded, disposeAppRuntime } from "@/node/services/di/appRuntime";
import { ProviderModelFactory } from "@/node/services/providerModelFactory";
import type { HostClock } from "@/node/utils/hostClock";
import { wirePromptCacheKeepWarm } from "./createPromptCacheKeepWarm";

const T0 = Date.UTC(2026, 11, 13, 9, 0, 0);
const OPUS = "anthropic:claude-opus-5-5";
const WORKSPACE = "run-keep-warm";
const PREFIX_TOKENS = 2000;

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
        cache_creation_input_tokens: PREFIX_TOKENS,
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

/** Anthropic as the run sees it: a stream for the chat request, JSON for a refresh. */
function network(sent: Array<Record<string, unknown>>): typeof fetch {
  return Object.assign((_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    sent.push(body);
    if (body.stream === true) {
      return Promise.resolve(
        new Response(STREAM, { status: 200, headers: { "content-type": "text/event-stream" } })
      );
    }
    const usage = { input_tokens: 4, cache_read_input_tokens: PREFIX_TOKENS, output_tokens: 0 };
    return Promise.resolve(
      new Response(
        JSON.stringify({ type: "message", content: [], stop_reason: "max_tokens", usage }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );
  }, fetch) as typeof fetch;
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
    dueInMs: () => timers.filter((t) => t.live).map((t) => t.at - now),
    /** Moves to the next live timer and runs it, then lets the refresh and its billing land. */
    async fireNext() {
      const timer = timers.filter((t) => t.live).sort((a, b) => a.at - b.at)[0];
      timer.live = false;
      now = timer.at;
      setSystemTime(new Date(now));
      timer.fn();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

describe("wirePromptCacheKeepWarm in the headless run graph", () => {
  let tempDir: string;
  let stores: ConfigStores;
  let root: CoreServicesRoot | undefined;

  afterEach(async () => {
    setSystemTime();
    if (root) {
      // Stops the providers.jsonc watcher, as ServiceContainer's shutdown does: a save in a test
      // would otherwise reach the workspace's sessions after the test ends.
      root.providerService.dispose();
      await closeScopeBounded(root.appFiberScope);
      await disposeAppRuntime(root.runtime.managed);
      root = undefined;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Builds the graph as `xum run` does, with the run's session registered. */
  async function startRun() {
    setSystemTime(new Date(T0));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-keep-warm-"));
    stores = createConfigStores(tempDir);
    root = createCoreServices({
      ...stores,
      extensionMetadataPath: path.join(tempDir, "extensionMetadata.json"),
    });
    const timers = manualClock();
    wirePromptCacheKeepWarm(root, { clock: timers.clock });
    const turn = { running: true };
    const chatEvents: WorkspaceChatMessage[] = [];
    const session = {
      getActiveTurnGeneration: () => (turn.running ? Symbol("turn") : undefined),
      emitChatEvent: (message: WorkspaceChatMessage) => void chatEvents.push(message),
      onChatEvent: () => () => undefined,
      onMetadataEvent: () => () => undefined,
    };
    root.workspaceService.registerSession(WORKSPACE, session as unknown as AgentSession);
    // The factory a turn builds its model with reads the graph's bindings, as AIService's does.
    const factory = new ProviderModelFactory(
      stores.config,
      root.providerService,
      root.turnRequestBuilderBindings,
      undefined,
      stores.providersConfigStore
    );
    const sent: Array<Record<string, unknown>> = [];
    const scope = factory.createPromptCacheTurnScope(WORKSPACE, {
      record: () => undefined,
      closeWorkspace: () => Promise.resolve(),
      reopenWorkspace: () => undefined,
    });
    const model = await factory.createModel(
      OPUS,
      {},
      {
        promptCacheScope: scope,
        providersConfig: {
          anthropic: { apiKey: "test-key", fetch: network(sent) },
        } as unknown as ProvidersConfig,
      }
    );
    if (!model.success) throw new Error("expected an Anthropic model");
    const result = streamText({
      model: model.data,
      messages: [{ role: "user", content: "run the long command" }],
      maxRetries: 0,
    });
    await result.consumeStream();
    return { root, timers, turn, chatEvents, sent };
  }

  it("refreshes the run's request while its tool runs, and bills the refresh to the run's session", async () => {
    const run = await startRun();
    expect(run.sent).toHaveLength(1);
    expect(run.timers.dueInMs()).toEqual([270_000]);

    await run.timers.fireNext();

    expect(run.sent).toHaveLength(2);
    expect(run.sent[1]).toEqual({ ...run.sent[0], max_tokens: 0, stream: false });
    // `xum run` sums its cost from these events (run.ts's chat listener).
    const deltas = run.chatEvents.filter((event) => event.type === "session-usage-delta");
    expect(deltas).toHaveLength(1);
    const billed = deltas[0].type === "session-usage-delta" ? deltas[0].byModelDelta : {};
    expect(Object.values(billed).map((usage) => usage.cached.tokens)).toEqual([PREFIX_TOKENS]);
    const ledger = await run.root.sessionUsageService.getSessionUsage(WORKSPACE);
    expect(Object.values(ledger?.byModel ?? {}).map((usage) => usage.cached.tokens)).toEqual([
      PREFIX_TOKENS,
    ]);
    // The next refresh is due one refresh window later.
    expect(run.timers.dueInMs()).toEqual([270_000]);
  });

  it("sends nothing once the run's turn has ended", async () => {
    const run = await startRun();
    run.turn.running = false;

    await run.timers.fireNext();

    expect(run.sent).toHaveLength(1);
    expect(run.chatEvents).toEqual([]);
  });

  it("sends nothing while the run's providers config has cacheKeepWarm false", async () => {
    const run = await startRun();
    stores.providersConfigStore.saveProvidersConfig({ anthropic: { cacheKeepWarm: false } });

    await run.timers.fireNext();

    expect(run.sent).toHaveLength(1);
    expect(run.chatEvents).toEqual([]);
  });
});
