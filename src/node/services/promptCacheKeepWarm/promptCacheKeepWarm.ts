/**
 * Prompt-cache keep-warm (on unless `cacheKeepWarm` is false under `anthropic` in
 * providers.jsonc, see createPromptCacheKeepWarm.ts): while a workspace waits for a wake it can
 * predict (a tool running inside its turn, a live child task, an armed monitor, a heartbeat),
 * resend its last Anthropic request with `max_tokens: 0` shortly before the cache entry expires,
 * so the wake reads the prefix instead of writing it again. Its laws live in
 * tests/oracles/promptCacheKeepWarm.oracle.ts; the decisions are in ./policy.ts.
 *
 * The capture sits inside the Anthropic cache wrapper, on the inner fetch: it sees the final
 * body as sent, and a refresh goes through the same inner fetch (the Coder route sets fresh
 * auth on every call). Each workspace keeps at most one capture, its latest identity's: a
 * request on another route, endpoint or model ends the old prefix's keep-warm.
 */

import type { HostClock } from "@/node/utils/hostClock";
import {
  DEVTOOLS_RUN_METADATA_ID_HEADER,
  DEVTOOLS_STEP_ID_HEADER,
} from "@/node/services/devToolsHeaderCapture";
import { refreshDueAt, shouldRefresh, type WakeSignals, type WarmPrefix } from "./policy";

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** The token classes a Messages API reply bills. */
export interface CacheUsage {
  inputTokens: number;
  cacheReadTokens: number;
  /** Every cache write; `cacheWrite1hTokens` of them at the 1h TTL. */
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
}

export interface PromptCacheKeepWarmDeps {
  /** Its timers must not keep the process alive (production unrefs them). */
  clock: HostClock;
  /** Never rejects: a failed lookup reports nothing pending. */
  wakeSignals(workspaceId: string, nowMs: number): Promise<WakeSignals>;
  /** What a reply with this usage bills, in nano-dollars. */
  priceUsage(modelString: string, usage: CacheUsage): number;
  /** Records a refresh's usage as headless spend. Never throws. */
  recordSpend(workspaceId: string, modelString: string, usage: CacheUsage): void;
}

/** One chat model's Anthropic wire, keyed like the prompt-cache prefix monitor's baselines. */
export interface KeepWarmWire {
  workspaceId: string;
  route: string;
  modelString: string;
  /** The turn's prompt-cache scope: a compaction's requests (`skip`) are never captured. */
  scope: { readonly skip: boolean };
  /** The TTL the request's markers carry, read per request. */
  ttl: () => "5m" | "1h";
  /** The fetch refreshes go through: the chat request's own chain. */
  refreshFetch: typeof fetch;
}

/** The last accepted request of a workspace, as sent, and the cache entry it left. */
interface Capture {
  /** Route, model and URL: another of them reaches another cache entry. */
  key: string;
  wire: KeepWarmWire;
  url: string;
  headers: Headers;
  body: string;
  prefix: WarmPrefix;
  /**
   * A refresh of this capture is out. A refused or lost request can hand the capture back
   * meanwhile; the refresh still read the entry, so its reply arms the next one, not the request.
   */
  refreshing: boolean;
}

interface WorkspaceState {
  capture?: Capture;
  cancelTimer: () => void;
  /** Bumped by every real request and by forget: a callback of an older one does nothing. */
  generation: number;
}

export class PromptCacheKeepWarm {
  private readonly states = new Map<string, WorkspaceState>();

  constructor(private readonly deps: PromptCacheKeepWarmDeps) {}

  /** Wraps the inner fetch of an Anthropic chat model so its requests are captured. */
  wrapFetch(inner: typeof fetch, wire: KeepWarmWire): typeof fetch {
    const capturing = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      wire.scope.skip || typeof init?.body !== "string"
        ? inner(input, init)
        : this.sendCaptured(inner, wire, input, init, init.body);
    return Object.assign(capturing, inner) as typeof fetch;
  }

  /**
   * Drops the workspace's prefix: a compaction, a context-epoch change (clear, start here,
   * rollover), or archive and removal made it stale.
   */
  forget(workspaceId: string): void {
    this.supersede(this.stateOf(workspaceId));
  }

  private stateOf(workspaceId: string): WorkspaceState {
    let state = this.states.get(workspaceId);
    if (state === undefined) {
      state = { cancelTimer: () => undefined, generation: 0 };
      this.states.set(workspaceId, state);
    }
    return state;
  }

  /** No refresh of the current capture may start or count after this. */
  private supersede(state: WorkspaceState): number {
    state.cancelTimer();
    state.capture = undefined;
    return ++state.generation;
  }

  private async sendCaptured(
    inner: typeof fetch,
    wire: KeepWarmWire,
    input: Parameters<typeof fetch>[0],
    init: RequestInit,
    body: string
  ): Promise<Response> {
    // Lifetime counts from the request's start, so take it before dispatch.
    const startMs = this.deps.clock.nowMs();
    const url = input instanceof Request ? input.url : String(input);
    const key = [wire.route, wire.modelString, url].join("\0");
    const state = this.stateOf(wire.workspaceId);
    // A refused or lost request touches no cache entry: the same identity's prefix comes back.
    const previous = state.capture?.key === key ? state.capture : undefined;
    const generation = this.supersede(state);
    const settle = () => {
      if (state.generation !== generation) return;
      state.capture ??= previous;
      if (state.capture?.refreshing !== true) this.arm(wire.workspaceId, state);
    };
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      settle();
      throw error;
    }
    const headers = new Headers(init.headers);
    // DevTools step headers belong to this request's step, not to its refreshes.
    headers.delete(DEVTOOLS_STEP_ID_HEADER);
    headers.delete(DEVTOOLS_RUN_METADATA_ID_HEADER);
    const commit = (usage: CacheUsage) => {
      if (state.generation !== generation) return;
      state.capture = {
        key,
        wire,
        url,
        headers,
        body,
        prefix: this.prefixOf(wire, usage, startMs),
        refreshing: false,
      };
    };
    // Every Messages API reply has a body: a stream, or a refusal's JSON error, which holds no
    // message_start and so commits nothing.
    const reply = response.body as ReadableStream<Uint8Array>;
    return new Response(watchReply(reply, commit, settle), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /** The entry a reply with this usage left: its cached prefix is what it read or wrote. */
  private prefixOf(wire: KeepWarmWire, usage: CacheUsage, startMs: number): WarmPrefix {
    const prefixTokens = usage.cacheReadTokens + usage.cacheWriteTokens;
    const oneHour = wire.ttl() === "1h";
    const billed = (counts: Partial<CacheUsage>) =>
      this.deps.priceUsage(wire.modelString, { ...NO_USAGE, ...counts });
    return {
      lastStartMs: startMs,
      ttlMs: oneHour ? ONE_HOUR_MS : FIVE_MINUTES_MS,
      refreshCost: billed({ inputTokens: usage.inputTokens, cacheReadTokens: prefixTokens }),
      rewriteCost: billed({
        cacheWriteTokens: prefixTokens,
        cacheWrite1hTokens: oneHour ? prefixTokens : 0,
      }),
      spentThisWait: 0,
    };
  }

  private arm(workspaceId: string, state: WorkspaceState): void {
    const capture = state.capture;
    if (capture === undefined) return;
    const delayMs = refreshDueAt(capture.prefix) - this.deps.clock.nowMs();
    // Nothing awaits a timer: each step below checks that its capture is still current.
    state.cancelTimer = this.deps.clock.setTimer(
      () => void this.refreshIfWorthIt(workspaceId, state, capture),
      delayMs
    );
  }

  private async refreshIfWorthIt(
    workspaceId: string,
    state: WorkspaceState,
    capture: Capture
  ): Promise<void> {
    const generation = state.generation;
    const nowMs = this.deps.clock.nowMs();
    const signals = await this.deps.wakeSignals(workspaceId, nowMs);
    // A real request that started meanwhile supersedes this refresh, even a refused or lost one
    // that handed the capture back: it armed the next refresh itself.
    if (state.generation !== generation || !shouldRefresh(capture.prefix, signals, nowMs)) return;
    capture.refreshing = true;
    let usage: CacheUsage;
    try {
      const json = JSON.parse(capture.body) as Record<string, unknown>;
      // Anthropic refuses max_tokens 0 on a stream ("stream cannot be true when max_tokens
      // is 0"); every other field stays as sent, so the refresh reads the same prefix.
      json.max_tokens = 0;
      json.stream = false;
      const response = await capture.wire.refreshFetch(capture.url, {
        method: "POST",
        headers: capture.headers,
        body: JSON.stringify(json),
      });
      if (!response.ok) return;
      usage = cacheUsageOf(((await response.json()) as { usage?: unknown }).usage);
    } catch {
      // A lost or refused refresh ends refreshing for this wait: it is never retried.
      return;
    } finally {
      capture.refreshing = false;
    }
    this.deps.recordSpend(workspaceId, capture.wire.modelString, usage);
    // Kept even while a real request supersedes the capture: a refused or lost one hands it back.
    capture.prefix = {
      ...capture.prefix,
      lastStartMs: nowMs,
      spentThisWait: capture.prefix.spentThisWait + capture.prefix.refreshCost,
    };
    if (state.capture === capture) this.arm(workspaceId, state);
  }
}

const NO_USAGE: CacheUsage = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
};

/** A token count of a reply's usage; a refresh's reply leaves out some fields. */
function countOf(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** The usage of a Messages API reply (message_start's, or a JSON reply's), read leniently. */
function cacheUsageOf(raw: unknown): CacheUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const split = (usage.cache_creation ?? {}) as Record<string, unknown>;
  return {
    inputTokens: countOf(usage.input_tokens),
    cacheReadTokens: countOf(usage.cache_read_input_tokens),
    cacheWriteTokens: countOf(usage.cache_creation_input_tokens),
    cacheWrite1hTokens: countOf(split.ephemeral_1h_input_tokens),
    outputTokens: countOf(usage.output_tokens),
  };
}

/**
 * Passes a streamed reply through unchanged. Its first data line is message_start, whose usage
 * goes to `onUsage`; `onSettled` runs once the stream ends, fails or is cancelled.
 */
function watchReply(
  stream: ReadableStream<Uint8Array>,
  onUsage: (usage: CacheUsage) => void,
  onSettled: () => void
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  // A cancel while a pull waits on the reply ends that read too: settle only the first time.
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    onSettled();
  };
  /** The reply's chunks of text until its first data line is read; released after it. */
  let head: string[] | undefined = [];
  const readHead = (chunk: Uint8Array) => {
    if (head === undefined) return;
    // Each chunk decodes on its own: a character split between chunks only ever falls inside a
    // JSON string (UTF-8 keeps ASCII bytes out of multi-byte characters), where it cannot move
    // a line end or a usage count.
    head.push(HEAD_DECODER.decode(chunk));
    // Complete lines only: the last one may continue in the next chunk.
    const line = head
      .join("")
      .split("\n")
      .slice(0, -1)
      .find((candidate) => candidate.startsWith("data:"));
    if (line === undefined) return;
    head = undefined;
    try {
      onUsage(
        cacheUsageOf(
          (JSON.parse(line.slice("data:".length)) as { message: { usage: unknown } }).message.usage
        )
      );
    } catch {
      // Not a message_start: this reply leaves the capture as it was.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        settle();
        throw error;
      }
      if (chunk.done) {
        settle();
        controller.close();
        return;
      }
      readHead(chunk.value);
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      settle();
      return reader.cancel(reason);
    },
  });
}

const HEAD_DECODER = new TextDecoder();
