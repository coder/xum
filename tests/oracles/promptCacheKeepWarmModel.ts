/**
 * The history grammar, model, driver and checks of the prompt-cache keep-warm oracle
 * (promptCacheKeepWarm.oracle.ts, whose opening comment states the laws). Test-free, so the
 * oracle file alone registers the properties.
 *
 * Vocabulary (ORC-009). A *request* is a chat request the driver sends through the real wire
 * chain (the Anthropic cache wrapper around the keep-warm capture around a fake network); a
 * *refresh* is a request production sends on its own. A *lineage* (model-only) is one cache
 * entry's history: the requests of one identity (route, model, endpoint) within one context
 * epoch, each body extending the last. A *wait* runs from an accepted request to the next
 * accepted request or stale event. *Pending* combines the production signals of WakeSignals:
 * a turn in progress, a live child (task, workspace turn or workflow run), an armed monitor,
 * a scheduled heartbeat.
 */

import fc from "fast-check";
import { pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import {
  PromptCacheKeepWarm,
  type CacheUsage,
} from "@/node/services/promptCacheKeepWarm/promptCacheKeepWarm";
import { wrapFetchWithAnthropicCacheControl } from "@/node/services/providerModelFactory";
import type { HostClock } from "@/node/utils/hostClock";
import fixture from "./promptCacheKeepWarm.fixture.json";

export const DECISION = "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-08";
export const CACHING_DOC =
  "Anthropic prompt caching, https://platform.claude.com/docs/en/build-with-claude/prompt-caching (read 2026-12-08)";
export const RECORDED =
  "the recorded live exchanges of 2026-12-08 (tests/oracles/promptCacheKeepWarm.fixture.json)";

export const WARM_AT_WAKE = "warm at wake";
export const NO_REFRESH_WITHOUT_WAKE = "no refresh without a pending wake";
export const SPEND_CAP = "spend cap";
export const KNOWN_WAKE_TIME = "known wake time";
export const REFRESH_BODY = "refresh body";
export const STALE_PREFIXES = "stale prefixes stay cold";

// ---------------------------------------------------------------------------------------------
// The wire facts the model uses, each with its source.
// ---------------------------------------------------------------------------------------------

export type Ttl = "5m" | "1h";
/** "The default TTL is 5 minutes"; a 1-hour TTL is the other option (CACHING_DOC). */
const TTL_MS: Record<Ttl, number> = { "5m": 300_000, "1h": 3_600_000 };
/** The safety margin before expiry: a decided constant (DECISION), not a measured one. */
const MARGIN_MS = 30_000;

interface Prices {
  input: number;
  read: number;
  write5m: number;
  write1h: number;
  output: number;
}
/** Nano-dollars per token, from models-extra.ts list prices (Opus 5.5, Haiku 5.5). */
const PRICES: Record<string, Prices> = {
  "anthropic:claude-opus-5-5": {
    input: 4000,
    read: 200,
    write5m: 5000,
    write1h: 8000,
    output: 20000,
  },
  "anthropic:claude-haiku-5-5": { input: 100, read: 10, write5m: 125, write1h: 200, output: 500 },
};

/**
 * The identities a workspace's requests can take. A request of another model, endpoint or route
 * reaches another cache entry, so it makes the previous identity's prefix stale.
 */
const IDENTITIES = [
  {
    route: "anthropic",
    modelString: "anthropic:claude-opus-5-5",
    wireModel: "claude-opus-5-5",
    url: fixture.realRequest.url,
    apiKey: "<key a>",
  },
  {
    route: "anthropic",
    modelString: "anthropic:claude-haiku-5-5",
    wireModel: "claude-haiku-5-5",
    url: fixture.realRequest.url,
    apiKey: "<key a>",
  },
  {
    route: "anthropic",
    modelString: "anthropic:claude-opus-5-5",
    wireModel: "claude-opus-5-5",
    url: "https://gateway.example.test/v1/messages",
    apiKey: "<key a>",
  },
  {
    route: "custom:second-account",
    modelString: "anthropic:claude-opus-5-5",
    wireModel: "claude-opus-5-5",
    url: fixture.realRequest.url,
    apiKey: "<key b>",
  },
] as const;

const WORKSPACE = "ws-keep-warm";
const START_MS = Date.UTC(2026, 11, 8, 9, 0, 0);
const DEVTOOLS_HEADERS = ["x-mux-devtools-step-id", "x-mux-devtools-run-metadata-id"];

// ---------------------------------------------------------------------------------------------
// Histories. A step comes some time after the one before it: whole TTLs plus a signed offset,
// so one shape reaches the same edges at 5m and 1h.
// ---------------------------------------------------------------------------------------------

/**
 * How a chat request ends: read to the end; cancelled by the chat after the first event, or
 * before reading anything (a Stop as the reply arrives); broken after the first event; refused
 * (529); or lost before any reply.
 */
export type RealReply = "complete" | "cancelled" | "abandoned" | "errored" | "rejected" | "lost";
export type RefreshReply = "recorded" | "minimal" | "bare" | "refused" | "lost";
export type HeartbeatMode = "normal" | "compact" | "reset";
export type StepKind =
  | "request"
  | "turn-end"
  | "child-start"
  | "child-settle"
  | "monitor-arm"
  | "monitor-stop"
  | "heartbeat"
  | "heartbeat-clear"
  | "compaction"
  | "context-replaced"
  | "side";

export interface Step {
  kind: StepKind;
  afterTtls: number;
  afterMs: number;
  /** request: which identity sends it, how it is answered, how many tokens it adds. */
  identity: number;
  reply: RealReply;
  growth: number;
  /** request: the reply's chunk size in characters. */
  chunk: number;
  /** heartbeat: when it is due, from now, and its context mode. */
  inTtls: number;
  inMs: number;
  mode: HeartbeatMode;
}

export interface History {
  ttl: Ttl;
  /** The first request's cached prefix (cache read + write tokens of its reply). */
  prefixTokens: number;
  /** The uncached input after the last marker, billed on every request. */
  tailTokens: number;
  refreshLatencyMs: number;
  /** How the network answers the refreshes, in order; "recorded" after the list. */
  refreshReplies: RefreshReply[];
  steps: Step[];
}

const weighted = <T extends string>(entries: [T, number][]) =>
  fc.oneof(...entries.map(([value, weight]) => ({ arbitrary: fc.constant(value), weight })));

/** Whole TTLs: mostly none or one, so steps land inside, around and past one entry's life. */
const ttlsArb = fc.oneof(
  { arbitrary: fc.constant(0), weight: 6 },
  { arbitrary: fc.constant(1), weight: 3 },
  { arbitrary: fc.integer({ min: 0, max: 45 }), weight: 1 }
);

const stepArb: fc.Arbitrary<Step> = fc.record({
  kind: weighted<StepKind>([
    ["request", 6],
    ["turn-end", 3],
    ["child-start", 2],
    ["child-settle", 2],
    ["monitor-arm", 1],
    ["monitor-stop", 1],
    ["heartbeat", 2],
    ["heartbeat-clear", 1],
    ["compaction", 1],
    ["context-replaced", 1],
    ["side", 1],
  ]),
  afterTtls: ttlsArb,
  afterMs: fc.integer({ min: -1_350_000, max: 1_350_000 }),
  identity: fc.integer({ min: 0, max: IDENTITIES.length - 1 }),
  reply: weighted<RealReply>([
    ["complete", 6],
    ["cancelled", 1],
    ["abandoned", 1],
    ["errored", 1],
    ["rejected", 1],
    ["lost", 1],
  ]),
  growth: fc.integer({ min: 0, max: 5000 }),
  chunk: fc.constantFrom(3, 64, 4096),
  inTtls: ttlsArb,
  inMs: fc.integer({ min: -1_350_000, max: 1_350_000 }),
  mode: fc.constantFrom<HeartbeatMode>("normal", "compact", "reset"),
});

export const historyArb: fc.Arbitrary<History> = fc.record({
  ttl: fc.constantFrom<Ttl>("5m", "1h"),
  prefixTokens: fc.integer({ min: 1, max: 200_000 }),
  tailTokens: fc.integer({ min: 0, max: 64 }),
  refreshLatencyMs: fc.constantFrom(0, 1000, 25_000),
  refreshReplies: fc.array(
    weighted<RefreshReply>([
      ["recorded", 4],
      ["minimal", 1],
      ["bare", 1],
      ["refused", 1],
      ["lost", 1],
    ]),
    { maxLength: 4 }
  ),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 8 }),
});

/** A step with every field at its plain value, for constructed histories. */
export function step(kind: StepKind, afterMs: number, fields: Partial<Step> = {}): Step {
  return {
    kind,
    afterTtls: 0,
    afterMs,
    identity: 0,
    reply: "complete",
    growth: 0,
    chunk: 4096,
    inTtls: 0,
    inMs: 0,
    mode: "normal",
    ...fields,
  };
}

// ---------------------------------------------------------------------------------------------
// The plan: absolute times, a heartbeat's own wake where it fires, and each request's lineage
// and prefix. Steps that the state does not allow (a settle with no live child) are dropped.
// ---------------------------------------------------------------------------------------------

export interface Signals {
  turn: boolean;
  children: number;
  monitors: number;
  heartbeat: { at: number; mode: HeartbeatMode } | null;
}

export type PlanOp =
  | { kind: "request"; request: number }
  /** A compaction turn: its request carries the lineage's body plus the compaction prompt. */
  | { kind: "compaction"; identity: number; epoch: number; ordinal: number }
  | { kind: "context-replaced" }
  | { kind: "side"; identity: number }
  | { kind: "signals" };

export interface PlanEvent {
  at: number;
  op: PlanOp;
  /** The pending signals once this event is applied. */
  after: Signals;
}

export interface RequestPlan {
  at: number;
  identity: number;
  reply: RealReply;
  chunk: number;
  lineage: string;
  /** Requests of this lineage before it (its body adds one exchange per earlier request). */
  ordinal: number;
  /** The context epoch's opening rows: 0 is the recorded chat, later ones a summary. */
  epoch: number;
  prefixTokens: number;
  /** Tokens of its prefix that the lineage's previous request already sent. */
  sharedTokens: number;
}

export interface Plan {
  history: History;
  ttlMs: number;
  events: PlanEvent[];
  requests: RequestPlan[];
  endAt: number;
}

const accepted = (reply: RealReply) => reply !== "rejected" && reply !== "lost";
const delayOf = (ttlMs: number, ttls: number, ms: number) => Math.max(0, ttls * ttlMs + ms);

export function resolve(history: History): Plan {
  const ttlMs = TTL_MS[history.ttl];
  const events: PlanEvent[] = [];
  const requests: RequestPlan[] = [];
  const signals: Signals = { turn: false, children: 0, monitors: 0, heartbeat: null };
  const lineagePrefix = new Map<string, { tokens: number; count: number }>();
  let at = START_MS;
  let identity = 0;
  let epoch = 0;
  const push = (op: PlanOp) =>
    events.push({ at, op, after: { ...signals, heartbeat: signals.heartbeat } });
  const request = (step: Pick<Step, "identity" | "reply" | "growth" | "chunk">) => {
    identity = step.identity;
    const lineage = `${step.identity}:${epoch}`;
    const before = lineagePrefix.get(lineage);
    const prefixTokens = before === undefined ? history.prefixTokens : before.tokens + step.growth;
    lineagePrefix.set(lineage, { tokens: prefixTokens, count: (before?.count ?? 0) + 1 });
    signals.turn = true;
    requests.push({
      at,
      identity: step.identity,
      reply: step.reply,
      chunk: step.chunk,
      lineage,
      ordinal: before?.count ?? 0,
      epoch,
      prefixTokens,
      sharedTokens: before?.tokens ?? 0,
    });
    push({ kind: "request", request: requests.length - 1 });
  };
  const compaction = () => {
    const ordinal = lineagePrefix.get(`${identity}:${epoch}`)?.count ?? 0;
    push({ kind: "compaction", identity, epoch, ordinal });
    epoch += 1;
  };
  const contextReplaced = () => {
    epoch += 1;
    push({ kind: "context-replaced" });
  };
  // A heartbeat's own turn: compact first, or reset the context, by its mode; then its request.
  const fireHeartbeatsUntil = (until: number) => {
    const due = signals.heartbeat;
    if (due === null || due.at > until) return;
    const resume = at;
    at = due.at;
    signals.heartbeat = null;
    push({ kind: "signals" });
    if (due.mode === "compact") compaction();
    if (due.mode === "reset") contextReplaced();
    request({ identity, reply: "complete", growth: 0, chunk: 4096 });
    at = resume;
  };
  for (const s of history.steps) {
    const next = at + delayOf(ttlMs, s.afterTtls, s.afterMs);
    fireHeartbeatsUntil(next);
    at = next;
    switch (s.kind) {
      case "request":
        request(s);
        break;
      case "compaction":
        compaction();
        break;
      case "context-replaced":
        contextReplaced();
        break;
      case "side":
        push({ kind: "side", identity });
        break;
      default:
        if (applySignalStep(signals, s, at, ttlMs)) push({ kind: "signals" });
    }
  }
  const lastAt = Math.max(at, signals.heartbeat?.at ?? at);
  fireHeartbeatsUntil(lastAt);
  return { history, ttlMs, events, requests, endAt: lastAt + 46 * ttlMs };
}

/** Applies a signal step; false when the state does not allow it (it is dropped). */
function applySignalStep(signals: Signals, s: Step, at: number, ttlMs: number): boolean {
  switch (s.kind) {
    case "turn-end":
      if (!signals.turn) return false;
      signals.turn = false;
      return true;
    case "child-start":
      signals.children += 1;
      return true;
    case "child-settle":
      if (signals.children === 0) return false;
      signals.children -= 1;
      return true;
    case "monitor-arm":
      signals.monitors += 1;
      return true;
    case "monitor-stop":
      if (signals.monitors === 0) return false;
      signals.monitors -= 1;
      return true;
    case "heartbeat":
      signals.heartbeat = { at: at + delayOf(ttlMs, s.inTtls, s.inMs), mode: s.mode };
      return true;
    default:
      signals.heartbeat = null;
      return true;
  }
}

// ---------------------------------------------------------------------------------------------
// The model. Pending: the signals the plan holds at each instant. An instant where events
// happen shows the signals before them and after each one, and production may act at any of
// those points (it reads the signals when a timer fires, before the instant's events, and arms
// after them), so a check accepts any of them.
// ---------------------------------------------------------------------------------------------

const NO_SIGNALS: Signals = { turn: false, children: 0, monitors: 0, heartbeat: null };
export const unknownWake = (s: Signals) => s.turn || s.children > 0 || s.monitors > 0;
export const pending = (s: Signals) => unknownWake(s) || s.heartbeat !== null;
export const heartbeatOnly = (s: Signals) => !unknownWake(s) && s.heartbeat !== null;

/** The signals in force just before the events at `t`. */
function signalsBefore(plan: Plan, t: number): Signals {
  let signals = NO_SIGNALS;
  for (const event of plan.events) {
    if (event.at >= t) break;
    signals = event.after;
  }
  return signals;
}

/** Every signal state the instant `t` shows. */
export function signalsAt(plan: Plan, t: number): Signals[] {
  return [
    signalsBefore(plan, t),
    ...plan.events.filter((event) => event.at === t).map((event) => event.after),
  ];
}

/** Whether `holds` is true at every point of [from, to). */
function throughout(plan: Plan, from: number, to: number, holds: (s: Signals) => boolean) {
  return (
    holds(signalsBefore(plan, from)) &&
    plan.events.every((event) => event.at < from || event.at >= to || holds(event.after))
  );
}

/** What one refresh and one rewrite of a request's prefix bill (CACHING_DOC pricing). */
export function costsOf(
  plan: Plan,
  request: RequestPlan
): { refresh: number; rewrite: number; tail: number } {
  const prices = PRICES[IDENTITIES[request.identity].modelString];
  const write = plan.history.ttl === "1h" ? prices.write1h : prices.write5m;
  const tail = plan.history.tailTokens * prices.input;
  return {
    refresh: request.prefixTokens * prices.read + tail,
    rewrite: request.prefixTokens * write,
    tail,
  };
}

export type Premise = "within the TTL" | "unknown wake" | "known wake" | "not judged";

export interface WaitExpectation {
  source: number;
  /** The next accepted request of the source's lineage, before any stale event. */
  wake: number | undefined;
  premise: Premise;
  /** Law 1: the wake finds the entry alive (unless a refresh of the wait failed). */
  warmRequired: boolean;
  /** When refreshes sent margin before each expiry, within one rewrite, stop keeping it. */
  horizon: number;
  /** The plan event that ends the wait (its wake or a stale event); none when nothing does. */
  end: number | undefined;
  /** known wake: the refreshes that bridge to the heartbeat, each sent margin before expiry. */
  needed: number | undefined;
}

export interface Expected {
  waits: WaitExpectation[];
}

const isStaleFor = (plan: Plan, event: PlanEvent, identity: number) =>
  event.op.kind === "compaction" ||
  event.op.kind === "context-replaced" ||
  (event.op.kind === "request" && plan.requests[event.op.request].identity !== identity);

export function model(plan: Plan): Expected {
  const stride = plan.ttlMs - MARGIN_MS;
  const waits = plan.requests.flatMap((source, index): WaitExpectation[] => {
    if (!accepted(source.reply)) return [];
    const { refresh, rewrite } = costsOf(plan, source);
    // The cap allows K refreshes; each one, sent margin before expiry, adds TTL - margin.
    const horizon = source.at + plan.ttlMs + Math.floor(rewrite / refresh) * stride;
    const later = plan.events.slice(
      plan.events.findIndex((event) => event.op.kind === "request" && event.op.request === index) +
        1
    );
    const endEvent = later.find(
      (event) =>
        isStaleFor(plan, event, source.identity) ||
        (event.op.kind === "request" && accepted(plan.requests[event.op.request].reply))
    );
    const end = endEvent === undefined ? undefined : plan.events.indexOf(endEvent);
    const wake =
      endEvent?.op.kind === "request" && !isStaleFor(plan, endEvent, source.identity)
        ? endEvent.op.request
        : undefined;
    const judge = (premise: Premise, warmRequired: boolean, needed?: number): WaitExpectation[] => [
      { source: index, wake, premise, warmRequired, horizon, end, needed },
    ];
    if (wake === undefined) return judge("not judged", false);
    const wakeAt = plan.requests[wake].at;
    const windowStart = source.at + plan.ttlMs - MARGIN_MS;
    if (wakeAt <= windowStart) return judge("within the TTL", true);
    if (throughout(plan, windowStart, wakeAt, unknownWake)) {
      return judge("unknown wake", wakeAt < horizon);
    }
    const heartbeat = signalsBefore(plan, windowStart).heartbeat;
    const sameHeartbeat = (s: Signals) => heartbeatOnly(s) && s.heartbeat === heartbeat;
    if (heartbeat?.mode === "normal" && throughout(plan, windowStart, wakeAt, sameHeartbeat)) {
      const needed = Math.floor((heartbeat.at - source.at - plan.ttlMs) / stride) + 1;
      return judge("known wake", needed * refresh < rewrite, needed);
    }
    return judge("not judged", false);
  });
  return { waits };
}

// ---------------------------------------------------------------------------------------------
// The driver. One real PromptCacheKeepWarm on a virtual clock; per identity, the real Anthropic
// cache wrapper around the real capture around a fake network that records every request it
// gets and answers from the recorded exchanges' shapes. The plan's signals feed wakeSignals.
// Time moves only between events: timers due before an event fire first (each settled before
// the next), timers due at the event's instant fire just before it without settling, so a
// refresh can race the event, and the reply streams complete at the instant they start.
// ---------------------------------------------------------------------------------------------

export interface Send {
  seq: number;
  at: number;
  identity: number;
  kind: "real" | "refresh" | "compaction" | "side";
  /** real: the plan's request index. */
  request: number | null;
  url: string;
  method: string | null;
  /** Lower-cased names, sorted. */
  headers: [string, string][];
  body: string | null;
  reply: RealReply | RefreshReply | "complete";
  /** refresh: the usage object of a 200 reply, if it had one. */
  replyUsage: Record<string, unknown> | null;
}

export interface Spend {
  seq: number;
  at: number;
  modelString: string;
  usage: CacheUsage;
}

export interface EventRecord {
  seq: number;
  index: number;
  kind: PlanOp["kind"];
}

interface Timer {
  at: number;
  order: number;
  fn: () => void;
  live: boolean;
  production: boolean;
}

class VirtualClock implements HostClock {
  private now: number;
  private readonly timers: Timer[] = [];
  private order = 0;
  fired = 0;
  /** Production's own timers live at once, at most; the service keeps one per workspace. */
  mostLive = 0;

  constructor(start: number) {
    this.now = start;
  }

  nowMs = () => this.now;

  setTimer = (fn: () => void, ms: number) => {
    const timer = this.add(fn, ms, true);
    this.mostLive = Math.max(
      this.mostLive,
      this.timers.filter((t) => t.live && t.production).length
    );
    return () => {
      timer.live = false;
    };
  };

  /** The fake network's latency: a timer of the driver's, not of production. */
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.add(resolve, ms, false));
  }

  private add(fn: () => void, ms: number, production: boolean): Timer {
    // A negative delay is due at once, as setTimeout treats it.
    const timer = {
      at: this.now + Math.max(0, ms),
      order: this.order++,
      fn,
      live: true,
      production,
    };
    this.timers.push(timer);
    return timer;
  }

  /** The earliest live timer due at or before `t` (strictly before when `before`). */
  private due(t: number, before: boolean): Timer | undefined {
    let first: Timer | undefined;
    for (const timer of this.timers) {
      if (!timer.live || timer.at > t || (before && timer.at === t)) continue;
      if (
        first === undefined ||
        timer.at < first.at ||
        (timer.at === first.at && timer.order < first.order)
      ) {
        first = timer;
      }
    }
    return first;
  }

  /** Fires one due timer; false when none is due. */
  fireNext(t: number, before: boolean): boolean {
    const timer = this.due(t, before);
    if (timer === undefined) return false;
    timer.live = false;
    this.now = Math.max(this.now, timer.at);
    this.fired += 1;
    if (this.fired > MAX_TIMER_FIRES)
      throw new Error(`driver bound: over ${MAX_TIMER_FIRES} timers fired`);
    timer.fn();
    return true;
  }

  advanceTo(t: number) {
    this.now = Math.max(this.now, t);
  }
}

const MAX_TIMER_FIRES = 4000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** One body per request: the recorded chat (or a later epoch's summary) plus its exchanges. */
function bodyOf(identity: number, epoch: number, ordinal: number): Record<string, unknown> {
  const base = fixture.realRequest.body;
  const opening =
    epoch === 0
      ? structuredClone(base.messages)
      : [{ role: "user", content: [{ type: "text", text: `<summary of context ${epoch}>` }] }];
  const exchanges = Array.from({ length: ordinal }, (_, k) => [
    { role: "assistant", content: [{ type: "text", text: `<reply ${k + 1}>` }] },
    { role: "user", content: [{ type: "text", text: `<message ${k + 1}>` }] },
  ]).flat();
  return { ...base, model: IDENTITIES[identity].wireModel, messages: [...opening, ...exchanges] };
}

function compactionBody(op: { identity: number; epoch: number; ordinal: number }) {
  const body = bodyOf(op.identity, op.epoch, op.ordinal);
  const messages = body.messages as unknown[];
  return {
    ...body,
    messages: [
      ...messages,
      { role: "user", content: [{ type: "text", text: "<compact the context>" }] },
    ],
  };
}

/** A real reply: the recorded stream's events with this request's usage. */
function streamText(plan: Plan, request: RequestPlan | undefined): string {
  const written = request === undefined ? 0 : request.prefixTokens - request.sharedTokens;
  const read = request?.sharedTokens ?? 0;
  const oneHour = plan.history.ttl === "1h";
  const tokens = {
    input_tokens: plan.history.tailTokens,
    cache_creation_input_tokens: written,
    cache_read_input_tokens: read,
  };
  const usageStart = {
    ...fixture.realReply.usageStart,
    ...tokens,
    cache_creation: {
      ephemeral_5m_input_tokens: oneHour ? 0 : written,
      ephemeral_1h_input_tokens: oneHour ? written : 0,
    },
  };
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_oracle",
          type: "message",
          role: "assistant",
          model: fixture.realRequest.body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usageStart,
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "<reply>" } },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: fixture.realReply.stopReason, stop_sequence: null },
        usage: { ...fixture.realReply.usageDelta, ...tokens },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
}

/** What the network answered a request with, and whether the chain passed a cancel back to it. */
interface Answer {
  status: number;
  statusText: string;
  headers: [string, string][];
  /** The text it sent; an errored reply breaks after it. */
  text: string;
  errored: boolean;
  /** The stream ended (all of it sent) or was cancelled through the chain. */
  closed: boolean;
  cancelled: boolean;
}

const sortedHeaders = (headers: Headers): [string, string][] =>
  Array.from(headers.entries(), ([name, value]): [string, string] => [
    name.toLowerCase(),
    value,
  ]).sort(([a], [b]) => a.localeCompare(b));

/**
 * The answer's text as a stream in chunks of `size` (the first one `first` long), then its end
 * or its break; a cancel is recorded on the answer.
 */
function streamOf(answer: Answer, size: number, first: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= answer.text.length) {
        answer.closed = true;
        if (answer.errored) controller.error(new Error("the reply stream broke"));
        else controller.close();
        return;
      }
      const length = offset === 0 ? first : size;
      controller.enqueue(encoder.encode(answer.text.slice(offset, offset + length)));
      offset += length;
    },
    // A connection closes some time after its cancel: the chain's cancel ends when it has.
    async cancel() {
      await new Promise((resolve) => setImmediate(resolve));
      answer.cancelled = true;
    },
  });
}

/** Where the network leaves its answer to one flagged request. */
interface Slot {
  answer?: Answer;
}

class DriverBound extends Error {
  constructor(what: string) {
    super(`driver bound: ${what}`);
  }
}

const OVERLOADED = JSON.stringify({
  type: "error",
  error: { type: "overloaded_error", message: "Overloaded" },
});

/** A network reply to a chat or compaction request, recorded so the chat's view can be compared. */
function answer(
  status: number,
  statusText: string,
  contentType: string,
  text: string,
  errored = false
): Answer {
  return {
    status,
    statusText,
    headers: sortedHeaders(
      new Headers({ "content-type": contentType, "request-id": `req_${status}_${text.length}` })
    ),
    text,
    errored,
    closed: false,
    cancelled: false,
  };
}

/** A refresh's 200 reply body, by its shape: as recorded, without the write split, or bare. */
function refreshReplyBody(reply: RefreshReply, prefixTokens: number, tailTokens: number) {
  const recorded = fixture.refreshReply.body;
  const { usage: _usage, ...bare } = recorded;
  switch (reply) {
    case "minimal":
      return {
        ...bare,
        usage: {
          input_tokens: tailTokens,
          cache_read_input_tokens: prefixTokens,
          output_tokens: 0,
        },
      };
    case "bare":
      return bare;
    default:
      return {
        ...recorded,
        usage: {
          ...recorded.usage,
          cache_read_input_tokens: prefixTokens,
          input_tokens: tailTokens,
        },
      };
  }
}

/** A body without the two fields a refresh changes; undefined when it is not JSON. */
const normalizedBody = (body: string): string | undefined => {
  try {
    const {
      max_tokens: _max,
      stream: _stream,
      ...rest
    } = JSON.parse(body) as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return undefined;
  }
};

export async function drive(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void
): Promise<void> {
  const clock = new VirtualClock(START_MS);
  let seq = 0;
  let signals = NO_SIGNALS;
  /** The flagged request the network gets next, and where it leaves its answer for the chat. */
  let expecting:
    | (({ kind: "real"; request: number } | { kind: "compaction" | "side" }) & { slot: Slot })
    | undefined;
  let refreshCount = 0;
  const bodies = new Map<string, number>();

  const inflight: Promise<void>[] = [];
  const errors: string[] = [];
  const keepWarm = new PromptCacheKeepWarm({
    clock,
    wakeSignals: (workspaceId) =>
      Promise.resolve({
        turnInProgress: workspaceId === WORKSPACE && signals.turn,
        taskOwnedWork: signals.children > 0,
        armedMonitors: signals.monitors,
        heartbeat:
          signals.heartbeat === null
            ? null
            : { atMs: signals.heartbeat.at, contextMode: signals.heartbeat.mode },
      }),
    priceUsage: (modelString, usage) => {
      const prices = PRICES[modelString];
      return (
        usage.inputTokens * prices.input +
        usage.cacheReadTokens * prices.read +
        (usage.cacheWriteTokens - usage.cacheWrite1hTokens) * prices.write5m +
        usage.cacheWrite1hTokens * prices.write1h +
        usage.outputTokens * prices.output
      );
    },
    recordSpend: (_workspaceId, modelString, usage) =>
      observe("spend", { seq: seq++, at: clock.nowMs(), modelString, usage } satisfies Spend),
  });

  const network = (identity: number): typeof fetch =>
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const flag = expecting;
        expecting = undefined;
        const kind = flag?.kind ?? "refresh";
        const body = typeof init?.body === "string" ? init.body : null;
        const record = (reply: Send["reply"], replyUsage: Send["replyUsage"]) =>
          observe("send", {
            seq: seq++,
            at: clock.nowMs(),
            identity,
            kind,
            request: flag?.kind === "real" ? flag.request : null,
            url: String(input as string),
            method: init?.method ?? null,
            headers: [...new Headers(init?.headers).entries()]
              .map(([name, value]): [string, string] => [name.toLowerCase(), value])
              .sort(([a], [b]) => a.localeCompare(b)),
            body,
            reply,
            replyUsage,
          } satisfies Send);
        if (flag !== undefined) {
          const request = flag.kind === "real" ? plan.requests[flag.request] : undefined;
          const reply = request?.reply ?? "complete";
          record(reply, null);
          if (flag.kind === "real")
            bodies.set(`${identity}\0${normalizedBody(body ?? "")}`, flag.request);
          if (reply === "lost") throw new TypeError("fetch failed");
          const sent =
            reply === "rejected"
              ? answer(529, "Overloaded", "application/json", OVERLOADED)
              : flag.kind === "side"
                ? answer(200, "OK", "application/json", "{}")
                : answer(
                    200,
                    "OK",
                    "text/event-stream",
                    streamText(plan, request),
                    reply === "errored"
                  );
          if (reply === "errored") sent.text = sent.text.slice(0, sent.text.indexOf("\n\n") + 2);
          flag.slot.answer = sent;
          const firstEvent = sent.text.indexOf("\n\n") + 2;
          const chunk = request?.chunk ?? 4096;
          return new Response(streamOf(sent, chunk, reply === "abandoned" ? firstEvent : chunk), {
            status: sent.status,
            statusText: sent.statusText,
            headers: sent.headers,
          });
        }
        const reply = plan.history.refreshReplies[refreshCount++] ?? "recorded";
        const source = bodies.get(`${identity}\0${normalizedBody(body ?? "")}`);
        const prefixTokens = source === undefined ? 0 : plan.requests[source].prefixTokens;
        const replyBody = refreshReplyBody(reply, prefixTokens, plan.history.tailTokens);
        const accepted = reply !== "refused" && reply !== "lost";
        record(reply, accepted && "usage" in replyBody ? replyBody.usage : null);
        if (plan.history.refreshLatencyMs > 0) await clock.sleep(plan.history.refreshLatencyMs);
        if (reply === "lost") throw new TypeError("fetch failed");
        if (reply === "refused") {
          return new Response(fixture.refusedRefresh.body, {
            status: fixture.refusedRefresh.status,
          });
        }
        return new Response(JSON.stringify(replyBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      { preconnect: () => undefined }
    );

  const chains = IDENTITIES.map((identity, index) => {
    const scope = { skip: false };
    const inner = network(index);
    const wrapped = keepWarm.wrapFetch(inner, {
      workspaceId: WORKSPACE,
      route: identity.route,
      modelString: identity.modelString,
      scope,
      ttl: () => plan.history.ttl,
      refreshFetch: inner,
    });
    return { scope, fetch: wrapFetchWithAnthropicCacheControl(wrapped, plan.history.ttl) };
  });

  // Reads a reply as a chat turn does, and records any way production changed it: its status,
  // headers or text, an error it added or hid, or a cancel it did not pass on to the network.
  const consume = async (sent: Promise<Response>, reply: RealReply, slot: Slot) => {
    let response: Response;
    try {
      response = await sent;
    } catch (error) {
      if (reply !== "lost") errors.push(`a chat request failed: ${String(error)}`);
      return;
    }
    if (reply === "lost") {
      errors.push("a lost request was answered");
      return;
    }
    // A request answered at all reached the network, which left its answer in the slot.
    const answered = slot.answer!;
    if (
      response.status !== answered.status ||
      response.statusText !== answered.statusText ||
      JSON.stringify(sortedHeaders(response.headers)) !== JSON.stringify(answered.headers)
    ) {
      errors.push("production changed a reply's status or headers");
    }
    const body = response.body as ReadableStream<Uint8Array>;
    let received = "";
    try {
      if (reply === "abandoned") {
        await new Promise((resolve) => setImmediate(resolve));
        await body.cancel();
      } else {
        const reader = body.getReader();
        for (let reads = 0; ; reads++) {
          if (reads > answered.text.length + 1) throw new DriverBound("a reply never ended");
          const chunk = await reader.read();
          if (chunk.done) break;
          received += decoder.decode(chunk.value, { stream: true });
          if (reply === "cancelled" && received.includes("\n\n")) {
            await reader.cancel();
            break;
          }
        }
        if (answered.errored) errors.push("a broken reply ended cleanly");
        else if (reply !== "cancelled" && received !== answered.text)
          errors.push("production changed a reply");
      }
    } catch (error) {
      if (error instanceof DriverBound || !answered.errored)
        errors.push(`a chat request failed: ${String(error)}`);
      else if (received !== answered.text) errors.push("production changed a reply");
    }
    if (
      (reply === "cancelled" || reply === "abandoned") &&
      !answered.cancelled &&
      !answered.closed
    ) {
      errors.push("production kept the network reading a reply the chat cancelled");
    }
  };

  const post = (identity: number, body: unknown, stepId: string) =>
    chains[identity].fetch(IDENTITIES[identity].url, {
      method: "POST",
      headers: {
        ...fixture.realRequest.headers,
        "x-api-key": IDENTITIES[identity].apiKey,
        "x-mux-devtools-step-id": stepId,
        "x-mux-devtools-run-metadata-id": `run-${stepId}`,
      },
      body: JSON.stringify(body),
    });

  const apply = (event: PlanEvent, index: number) => {
    observe("event", { seq: seq++, index, kind: event.op.kind } satisfies EventRecord);
    signals = event.after;
    const op = event.op;
    switch (op.kind) {
      case "request": {
        const request = plan.requests[op.request];
        const slot: Slot = {};
        expecting = { kind: "real", request: op.request, slot };
        const sent = post(
          request.identity,
          bodyOf(request.identity, request.epoch, request.ordinal),
          `step-${op.request}`
        );
        expecting = undefined;
        inflight.push(consume(sent, request.reply, slot));
        return;
      }
      case "compaction": {
        // TurnRequestBuilder marks the compaction before any request: the scope's hook drops
        // the workspace's prefix, and the compaction's own requests are skipped.
        keepWarm.forget(WORKSPACE);
        chains[op.identity].scope.skip = true;
        const slot: Slot = {};
        expecting = { kind: "compaction", slot };
        const sent = post(op.identity, compactionBody(op), "step-compaction");
        expecting = undefined;
        chains[op.identity].scope.skip = false;
        inflight.push(consume(sent, "complete", slot));
        return;
      }
      case "context-replaced":
        keepWarm.forget(WORKSPACE);
        return;
      case "side": {
        const slot: Slot = {};
        expecting = { kind: "side", slot };
        const sent = chains[op.identity].fetch(IDENTITIES[op.identity].url);
        expecting = undefined;
        inflight.push(consume(sent, "complete", slot));
        return;
      }
      case "signals":
        return;
    }
  };

  const settle = async () => {
    for (let turn = 0; turn < 3; turn++) {
      await Promise.all(inflight.splice(0));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const runTimers = async (t: number, before: boolean) => {
    while (clock.fireNext(t, before)) await settle();
  };

  const onRejection = (reason: unknown) => errors.push(`unhandled rejection: ${String(reason)}`);
  process.on("unhandledRejection", onRejection);
  try {
    let index = 0;
    while (index < plan.events.length) {
      const at = plan.events[index].at;
      await runTimers(at, true);
      clock.advanceTo(at);
      // Timers due at this instant fire before its events, without settling.
      while (clock.fireNext(at, false));
      while (index < plan.events.length && plan.events[index].at === at) {
        // A workspace streams one chat request at a time: the next waits for the replies before it.
        if (plan.events[index].op.kind === "request" && inflight.length > 0) await settle();
        apply(plan.events[index], index);
        index += 1;
      }
      await settle();
    }
    await runTimers(plan.endAt, false);
  } catch (error) {
    errors.push(String(error));
  } finally {
    // The service arms one refresh timer per workspace; a second live one is a leaked timer.
    if (clock.mostLive > 1)
      errors.push(`driver bound: ${clock.mostLive} refresh timers live at once`);
    process.off("unhandledRejection", onRejection);
    for (const error of errors) observe("error", error);
  }
}

// ---------------------------------------------------------------------------------------------
// The checks. Each reads the trace through one simulator of Anthropic's cache for each lineage
// (CACHING_DOC): an entry lives while less than its TTL has passed since the start of the last
// accepted request or refresh that read or wrote it; a refresh of a live entry bills the
// prefix at the read price plus the uncached tail, of an expired one the write price. A
// refused or lost request touches nothing and bills nothing (the prefix monitor's rule).
// ---------------------------------------------------------------------------------------------

const ofCheckpoint = <T>(trace: readonly Observation[], checkpoint: string) =>
  trace.filter((o) => o.checkpoint === checkpoint).map((o) => o.value as T);

export const sendsOf = (trace: readonly Observation[]) => ofCheckpoint<Send>(trace, "send");
export const spendsOf = (trace: readonly Observation[]) => ofCheckpoint<Spend>(trace, "spend");
const eventsOf = (trace: readonly Observation[]) => ofCheckpoint<EventRecord>(trace, "event");
const refreshAccepted = (reply: Send["reply"]) => reply !== "refused" && reply !== "lost";

interface SimulatedRefresh {
  send: Send;
  /** The last accepted chat request of the refresh's identity before it. */
  source: number | undefined;
  /** When the source's lineage was last touched before this refresh. */
  lastTouch: number | undefined;
  cost: number;
}

interface Simulation {
  /** Whether each accepted chat request found its lineage's entry alive. */
  warm: Map<number, boolean>;
  refreshes: SimulatedRefresh[];
}

export function simulate(plan: Plan, trace: readonly Observation[]): Simulation {
  const touched = new Map<string, number>();
  const lastAccepted = new Map<number, number>();
  const warm = new Map<number, boolean>();
  const refreshes: SimulatedRefresh[] = [];
  const alive = (lineage: string, at: number) => {
    const last = touched.get(lineage);
    return last !== undefined && at - last < plan.ttlMs;
  };
  for (const send of sendsOf(trace)) {
    if (send.kind === "real" && send.request !== null) {
      const request = plan.requests[send.request];
      warm.set(send.request, alive(request.lineage, send.at));
      if (!accepted(request.reply)) continue;
      touched.set(request.lineage, send.at);
      lastAccepted.set(send.identity, send.request);
    }
    if (send.kind !== "refresh") continue;
    const source = lastAccepted.get(send.identity);
    if (source === undefined) {
      refreshes.push({ send, source, lastTouch: undefined, cost: 0 });
      continue;
    }
    const request = plan.requests[source];
    const lastTouch = touched.get(request.lineage);
    const { refresh, rewrite, tail } = costsOf(plan, request);
    const accept = refreshAccepted(send.reply);
    const cost = !accept ? 0 : alive(request.lineage, send.at) ? refresh : rewrite + tail;
    if (accept) touched.set(request.lineage, send.at);
    refreshes.push({ send, source, lastTouch, cost });
  }
  return { warm, refreshes };
}

const errorVerdict = (trace: readonly Observation[], law: string): Verdict | undefined => {
  const error = ofCheckpoint<string>(trace, "error")[0];
  return error === undefined ? undefined : violation("driver", `production failed: ${error}`, law);
};
const offset = (at: number) => `+${at - START_MS} ms`;

export function checkWarmAtWake(
  plan: Plan,
  trace: readonly Observation[],
  expected: Expected
): Verdict {
  const failed = errorVerdict(trace, WARM_AT_WAKE);
  if (failed) return failed;
  const sim = simulate(plan, trace);
  for (const wait of expected.waits) {
    if (!wait.warmRequired || wait.wake === undefined) continue;
    // A refused or lost refresh ends refreshing for its wait (see limits).
    if (sim.refreshes.some((r) => r.source === wait.source && !refreshAccepted(r.send.reply)))
      continue;
    if (sim.warm.get(wait.wake) === true) continue;
    const wake = plan.requests[wait.wake];
    return violation(
      "wake",
      `request ${wait.wake} at ${offset(wake.at)} (${wait.premise}, after request ${wait.source} at ${offset(plan.requests[wait.source].at)}, horizon ${offset(wait.horizon)}) found its cache entry expired`,
      WARM_AT_WAKE
    );
  }
  return pass;
}

export function checkNoRefreshWithoutWake(plan: Plan, trace: readonly Observation[]): Verdict {
  const failed = errorVerdict(trace, NO_REFRESH_WITHOUT_WAKE);
  if (failed) return failed;
  for (const send of sendsOf(trace)) {
    if (send.kind !== "refresh" || signalsAt(plan, send.at).some(pending)) continue;
    return violation(
      "refresh",
      `a refresh at ${offset(send.at)} while nothing was pending`,
      NO_REFRESH_WITHOUT_WAKE
    );
  }
  return pass;
}

/** A refresh reply's usage as a lenient reader sees it: a missing count is 0. */
function usageOfReply(raw: Record<string, unknown> | null): CacheUsage {
  const count = (value: unknown) => (typeof value === "number" ? value : 0);
  const split = (raw?.cache_creation ?? {}) as Record<string, unknown>;
  return {
    inputTokens: count(raw?.input_tokens),
    cacheReadTokens: count(raw?.cache_read_input_tokens),
    cacheWriteTokens: count(raw?.cache_creation_input_tokens),
    cacheWrite1hTokens: count(split.ephemeral_1h_input_tokens),
    outputTokens: count(raw?.output_tokens),
  };
}

export function checkSpendCap(plan: Plan, trace: readonly Observation[]): Verdict {
  const failed = errorVerdict(trace, SPEND_CAP);
  if (failed) return failed;
  const spent = new Map<number, number>();
  for (const refresh of simulate(plan, trace).refreshes) {
    if (refresh.source === undefined) continue;
    const total = (spent.get(refresh.source) ?? 0) + refresh.cost;
    spent.set(refresh.source, total);
    const { rewrite } = costsOf(plan, plan.requests[refresh.source]);
    if (total > rewrite) {
      return violation(
        "refresh",
        `refreshes of request ${refresh.source} billed ${total} n$ by ${offset(refresh.send.at)}, over one rewrite (${rewrite} n$)`,
        SPEND_CAP
      );
    }
  }
  // The spend Xum records is what the provider billed for each refresh it accepted.
  const billed = sendsOf(trace)
    .filter((send) => send.kind === "refresh" && refreshAccepted(send.reply))
    .map((send) => ({
      modelString: IDENTITIES[send.identity].modelString,
      usage: usageOfReply(send.replyUsage),
    }));
  const recorded = spendsOf(trace).map(({ modelString, usage }) => ({ modelString, usage }));
  return JSON.stringify(recorded) === JSON.stringify(billed)
    ? pass
    : violation(
        "spend",
        "the recorded refresh spend differs from the billed refreshes",
        SPEND_CAP,
        {
          actual: recorded,
          expected: billed,
        }
      );
}

export function checkKnownWakeTime(plan: Plan, trace: readonly Observation[]): Verdict {
  const failed = errorVerdict(trace, KNOWN_WAKE_TIME);
  if (failed) return failed;
  const stride = plan.ttlMs - MARGIN_MS;
  for (const refresh of simulate(plan, trace).refreshes) {
    const states = signalsAt(plan, refresh.send.at);
    if (
      refresh.source === undefined ||
      refresh.lastTouch === undefined ||
      !states.every(heartbeatOnly)
    ) {
      continue;
    }
    const { refresh: cost, rewrite } = costsOf(plan, plan.requests[refresh.source]);
    const expiresAt = refresh.lastTouch + plan.ttlMs;
    const forbidden = (s: Signals) => {
      const heartbeat = s.heartbeat as { at: number; mode: HeartbeatMode };
      const needed = Math.floor((heartbeat.at - expiresAt) / stride) + 1;
      return heartbeat.mode !== "normal" || needed * cost >= rewrite;
    };
    if (states.every(forbidden)) {
      return violation(
        "refresh",
        `a refresh at ${offset(refresh.send.at)} for a heartbeat that rebuilds the prompt or costs one rewrite or more to bridge`,
        KNOWN_WAKE_TIME
      );
    }
  }
  return pass;
}

const headersWithout = (headers: [string, string][], names: string[]) =>
  headers.filter(([name]) => !names.includes(name));

export function checkRefreshBody(plan: Plan, trace: readonly Observation[]): Verdict {
  const failed = errorVerdict(trace, REFRESH_BODY);
  if (failed) return failed;
  const lastAccepted = new Map<number, Send>();
  for (const send of sendsOf(trace)) {
    if (
      send.kind === "real" &&
      send.request !== null &&
      accepted(plan.requests[send.request].reply)
    ) {
      lastAccepted.set(send.identity, send);
    }
    if (send.kind !== "refresh") continue;
    const source = lastAccepted.get(send.identity);
    const at = offset(send.at);
    if (source?.body == null || send.body === null) {
      return violation(
        "refresh",
        `a refresh at ${at} with no chat request of its wire before it`,
        REFRESH_BODY
      );
    }
    const sent = JSON.parse(source.body) as Record<string, unknown>;
    // Only max_tokens and stream change; every other field keeps its bytes and its place.
    const expectedBody = JSON.stringify({ ...sent, max_tokens: 0, stream: false });
    if (send.body !== expectedBody) {
      return violation(
        "refresh",
        `the refresh at ${at} is not request ${source.request}'s body with max_tokens 0 and stream false`,
        REFRESH_BODY,
        {
          actual: send.body,
          expected: expectedBody,
        }
      );
    }
    const expectedHeaders = headersWithout(source.headers, DEVTOOLS_HEADERS);
    if (
      send.method !== "POST" ||
      send.url !== source.url ||
      JSON.stringify(send.headers) !== JSON.stringify(expectedHeaders)
    ) {
      return violation(
        "refresh",
        `the refresh at ${at} left request ${source.request}'s wire (method, URL or headers)`,
        REFRESH_BODY,
        {
          actual: { method: send.method, url: send.url, headers: send.headers },
          expected: { method: "POST", url: source.url, headers: expectedHeaders },
        }
      );
    }
    // The recorded exchange: this body, refreshed, is the body Anthropic accepted on 2026-12-08.
    if (
      JSON.stringify(sent) === JSON.stringify(fixture.realRequest.body) &&
      JSON.stringify(JSON.parse(send.body)) !== JSON.stringify(fixture.refreshRequest.body)
    ) {
      return violation(
        "refresh",
        `the refresh at ${at} differs from the recorded refresh`,
        REFRESH_BODY
      );
    }
  }
  return pass;
}

export function checkStalePrefixes(plan: Plan, trace: readonly Observation[]): Verdict {
  const failed = errorVerdict(trace, STALE_PREFIXES);
  if (failed) return failed;
  const sends = sendsOf(trace);
  const staleEvents = eventsOf(trace).filter(
    (e) => e.kind === "compaction" || e.kind === "context-replaced"
  );
  for (const refresh of sends) {
    if (refresh.kind !== "refresh" || refresh.body === null) continue;
    const prefix = normalizedBody(refresh.body);
    const at = offset(refresh.at);
    const source = sends
      .filter(
        (send) =>
          send.seq < refresh.seq &&
          send.identity === refresh.identity &&
          send.body !== null &&
          (send.kind === "compaction" ||
            (send.kind === "real" &&
              send.request !== null &&
              accepted(plan.requests[send.request].reply))) &&
          normalizedBody(send.body) === prefix
      )
      .at(-1);
    if (source === undefined) continue;
    if (source.kind === "compaction") {
      return violation(
        "refresh",
        `the refresh at ${at} resends a compaction's request`,
        STALE_PREFIXES
      );
    }
    const between = (seq: number) => seq > source.seq && seq < refresh.seq;
    const stale =
      staleEvents.find((e) => between(e.seq))?.kind ??
      sends.find(
        (send) =>
          between(send.seq) &&
          (send.kind === "real" || send.kind === "compaction") &&
          send.identity !== source.identity
      )?.kind;
    if (stale !== undefined) {
      return violation(
        "refresh",
        `the refresh at ${at} resends request ${source.request}'s prefix after a ${stale === "real" ? "switch to another route, endpoint or model" : stale}`,
        STALE_PREFIXES
      );
    }
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// The states the laws depend on, and the constructed histories that enter them. Most edges are
// times relative to a request (the window, expiry, the horizon) and costs relative to one
// rewrite: Opus at 5m with no uncached tail bills a refresh at 1/25 of a rewrite, so its cap
// allows exactly 25 refreshes and its bridges reach exact equality.
// ---------------------------------------------------------------------------------------------

export const STATES = {
  withinTtl: "a wake within the TTL",
  atWindow: "a wake at the window",
  atExpiry: "a wake at expiry",
  turnPastTtl: "a wake past the TTL in a turn",
  childPastTtl: "a wake past the TTL on a child",
  monitorPastTtl: "a wake past the TTL on a monitor",
  hourPastTtl: "a 1h wake past the TTL",
  hourDayLater: "a 1h wake a day later",
  beforeHorizon: "a wake just before the horizon",
  atHorizon: "a wake at the horizon",
  duringRefresh: "a request during a refresh",
  failedDuringRefresh: "a refused or lost request during a refresh",
  bridged: "a bridged heartbeat",
  beforeExpiry: "a heartbeat due before expiry",
  bridgeEqualsRewrite: "bridging costs one rewrite",
  bridgeUnderRewrite: "bridging costs just under one rewrite",
  compactHeartbeat: "a heartbeat that compacts",
  resetHeartbeat: "a heartbeat that resets",
  idle: "an idle wait",
  pendingEnds: "pending ends mid-wait",
  capReached: "the cap reached",
  capWithTail: "the cap reached with an uncached tail",
  capAfterCancel: "the cap reached after a cancelled reply",
  refusedAfterExpiry: "a refused request after its prefix expired",
  refusedAtExpiry: "a refused request at its prefix's expiry",
  heartbeatPastHorizon: "a heartbeat past the horizon",
  refusedRefresh: "a refused refresh",
  lostRefresh: "a lost refresh",
  bareReply: "a refresh reply without usage",
  minimalReply: "a refresh reply with minimal usage",
  rejectedInWait: "a rejected request in a wait",
  lostInWait: "a lost request in a wait",
  cancelledSource: "a cancelled reply waits",
  abandonedSource: "an abandoned reply waits",
  erroredSource: "an errored reply waits",
  chunkedStart: "a message_start in 3-character chunks",
  sideInWait: "a side request in a wait",
  compaction: "a compaction in a wait",
  compactionWhileStreaming: "a compaction while a reply streams",
  compactionThenRefused: "a compaction while a reply streams, then a refused request",
  contextReplaced: "a context replacement in a wait",
  modelSwitch: "a model switch",
  endpointSwitch: "an endpoint switch",
  routeSwitch: "a route switch",
  rejectedSwitch: "a rejected switch",
  recorded: "the recorded exchange",
  laterRequest: "a later request's refresh",
  secondAccount: "a second account's refresh",
  hourRefresh: "a 1h refresh",
} as const;
export const ALL_STATES: string[] = Object.values(STATES);
export const measuredBesides = (states: readonly string[]) =>
  ALL_STATES.filter((state) => !states.includes(state));

/** The last refresh the cap allows, each sent margin before expiry. */
const lastDueOf = (plan: Plan, wait: WaitExpectation) => wait.horizon - plan.ttlMs;

/** Whether a refresh of the wait's prefix would come due at or after `t`, while a wake is pending. */
function refreshDueAfter(plan: Plan, wait: WaitExpectation, t: number): boolean {
  const source = plan.requests[wait.source];
  const stride = plan.ttlMs - MARGIN_MS;
  const windowStart = source.at + stride;
  const onSchedule = t <= windowStart || throughout(plan, windowStart, t, unknownWake);
  return onSchedule && t <= lastDueOf(plan, wait) && throughout(plan, t, t + stride, unknownWake);
}

function switchStates(from: number, to: RequestPlan): string[] {
  const [a, b] = [IDENTITIES[from], IDENTITIES[to.identity]];
  return [
    ...(a.modelString === b.modelString ? [] : [STATES.modelSwitch]),
    ...(a.url === b.url ? [] : [STATES.endpointSwitch]),
    ...(a.route === b.route ? [] : [STATES.routeSwitch]),
    ...(accepted(to.reply) ? [] : [STATES.rejectedSwitch]),
  ];
}

function waitStates(plan: Plan, wait: WaitExpectation): string[] {
  const source = plan.requests[wait.source];
  const windowStart = source.at + plan.ttlMs - MARGIN_MS;
  const expiry = source.at + plan.ttlMs;
  const endAt = wait.end === undefined ? plan.endAt : plan.events[wait.end].at;
  const states: string[] = [];
  const add = (holds: boolean, ...names: string[]) => holds && states.push(...names);
  const first = signalsBefore(plan, windowStart);
  if (wait.wake !== undefined) {
    const wake = plan.requests[wait.wake];
    const unknownWarm = wait.premise === "unknown wake" && wait.warmRequired;
    const between = plan.requests.filter(
      (r) => r.at > source.at && r.at < wake.at && r.identity === source.identity
    );
    add(wait.premise === "within the TTL", STATES.withinTtl);
    add(wait.premise === "within the TTL" && wake.at === windowStart, STATES.atWindow);
    add(unknownWarm && wake.at === expiry, STATES.atExpiry);
    add(unknownWarm && wake.at > expiry && first.turn, STATES.turnPastTtl);
    add(unknownWarm && wake.at > expiry && !first.turn && first.children > 0, STATES.childPastTtl);
    add(
      unknownWarm && wake.at > expiry && !first.turn && first.children === 0,
      STATES.monitorPastTtl
    );
    add(unknownWarm && wake.at > expiry && plan.history.ttl === "1h", STATES.hourPastTtl);
    add(
      unknownWarm && plan.history.ttl === "1h" && wake.at - source.at > 26 * plan.ttlMs,
      STATES.hourDayLater
    );
    add(
      unknownWarm && wait.horizon > expiry && wait.horizon - wake.at <= 1000,
      STATES.beforeHorizon
    );
    add(
      wait.premise === "unknown wake" && wake.at >= wait.horizon && wake.at - wait.horizon < 1000,
      STATES.atHorizon
    );
    add(
      unknownWarm &&
        wake.at > windowStart &&
        plan.events.some((e) => e.op.kind === "side" && e.at > source.at && e.at < wake.at),
      STATES.sideInWait
    );
    add(
      unknownWarm && wake.at > expiry && between.some((r) => r.reply === "rejected"),
      STATES.rejectedInWait
    );
    add(
      unknownWarm && wake.at > expiry && between.some((r) => r.reply === "lost"),
      STATES.lostInWait
    );
    add(unknownWarm && wake.at > expiry && source.reply === "cancelled", STATES.cancelledSource);
    add(unknownWarm && wake.at > expiry && source.reply === "abandoned", STATES.abandonedSource);
    add(unknownWarm && wake.at > expiry && source.reply === "errored", STATES.erroredSource);
    add(unknownWarm && wake.at > expiry && source.chunk === 3, STATES.chunkedStart);
    if (wait.premise === "known wake" && wait.needed !== undefined) {
      const { refresh, rewrite } = costsOf(plan, source);
      add(wait.warmRequired && wake.at > expiry, STATES.bridged);
      add(wait.warmRequired && wake.at > windowStart && wake.at < expiry, STATES.beforeExpiry);
      add(wait.needed * refresh === rewrite, STATES.bridgeEqualsRewrite);
      add(
        wait.warmRequired && wait.needed >= 1 && (wait.needed + 1) * refresh >= rewrite,
        STATES.bridgeUnderRewrite
      );
    }
  }
  if (endAt > windowStart) {
    add(
      signalsAt(plan, windowStart).every((s) => !pending(s)),
      STATES.idle
    );
    const heartbeat = heartbeatOnly(first) ? first.heartbeat : null;
    add(heartbeat?.mode === "compact" && heartbeat.at > windowStart, STATES.compactHeartbeat);
    add(heartbeat?.mode === "reset" && heartbeat.at > windowStart, STATES.resetHeartbeat);
    const keptUntil = Math.min(endAt, wait.horizon);
    add(
      unknownWake(first) &&
        plan.events.some((e) => e.at > windowStart && e.at < keptUntil && !pending(e.after)),
      STATES.pendingEnds
    );
    const capReached =
      wait.horizon > expiry &&
      endAt >= wait.horizon &&
      throughout(plan, windowStart, wait.horizon, unknownWake);
    add(capReached, STATES.capReached);
    add(capReached && plan.history.tailTokens > 0, STATES.capWithTail);
    add(capReached && source.reply === "cancelled", STATES.capAfterCancel);
    const lastCall = wait.horizon - MARGIN_MS;
    add(
      wait.horizon > expiry &&
        endAt > lastCall &&
        unknownWake(first) &&
        throughout(plan, windowStart, lastCall, pending) &&
        signalsAt(plan, lastCall).every(
          (s) =>
            heartbeatOnly(s) && s.heartbeat?.mode === "normal" && s.heartbeat.at >= wait.horizon
        ),
      STATES.heartbeatPastHorizon
    );
  }
  if (wait.wake === undefined && wait.end !== undefined) {
    const event = plan.events[wait.end];
    if (refreshDueAfter(plan, wait, event.at)) {
      add(event.op.kind === "compaction", STATES.compaction);
      add(event.op.kind === "context-replaced", STATES.contextReplaced);
      if (event.op.kind === "request")
        states.push(...switchStates(source.identity, plan.requests[event.op.request]));
    }
  }
  return states;
}

/** States of the plan's events alone: refused requests and stale events next to replies. */
function eventStates(plan: Plan): string[] {
  const stride = plan.ttlMs - MARGIN_MS;
  const states: string[] = [];
  plan.requests.forEach((request, index) => {
    if (accepted(request.reply)) return;
    const before = plan.requests
      .slice(0, index)
      .filter((r) => r.lineage === request.lineage && accepted(r.reply))
      .at(-1);
    // The refused request starts a turn: pending from just after it.
    if (
      before === undefined ||
      !throughout(plan, request.at + 1, request.at + 2 * stride, unknownWake)
    )
      return;
    if (request.at > before.at + plan.ttlMs) states.push(STATES.refusedAfterExpiry);
    if (request.at === before.at + plan.ttlMs) states.push(STATES.refusedAtExpiry);
  });
  plan.events.forEach((event, index) => {
    const previous = plan.events[index - 1];
    if (
      event.op.kind !== "compaction" ||
      previous?.op.kind !== "request" ||
      previous.at !== event.at ||
      !accepted(plan.requests[previous.op.request].reply) ||
      plan.requests[previous.op.request].ordinal === 0 ||
      !throughout(plan, event.at + 1, event.at + 2 * stride, unknownWake)
    ) {
      return;
    }
    states.push(STATES.compactionWhileStreaming);
    const next = plan.events.slice(index + 1).find((e) => e.op.kind === "request");
    if (
      next?.op.kind === "request" &&
      !accepted(plan.requests[next.op.request].reply) &&
      next.at < event.at + stride
    ) {
      states.push(STATES.compactionThenRefused);
    }
  });
  return states;
}

function traceStates(plan: Plan, trace: readonly Observation[]): string[] {
  const sends = sendsOf(trace);
  const refreshes = simulate(plan, trace).refreshes;
  const recordedBody = JSON.stringify(fixture.refreshRequest.body);
  const latency = plan.history.refreshLatencyMs;
  const states: string[] = [];
  const add = (holds: boolean, name: string) => holds && states.push(name);
  add(
    refreshes.some((r) => r.send.reply === "refused"),
    STATES.refusedRefresh
  );
  add(
    refreshes.some((r) => r.send.reply === "lost"),
    STATES.lostRefresh
  );
  add(
    refreshes.some((r) => r.send.reply === "bare"),
    STATES.bareReply
  );
  add(
    refreshes.some((r) => r.send.reply === "minimal"),
    STATES.minimalReply
  );
  add(
    refreshes.some((r) =>
      sends.some((s) => s.kind === "real" && s.seq > r.send.seq && s.at < r.send.at + latency)
    ),
    STATES.duringRefresh
  );
  // The refused or lost request hands the capture back while the refresh is still out.
  add(
    refreshes.some((r) =>
      sends.some(
        (s) =>
          s.kind === "real" &&
          s.request !== null &&
          !accepted(plan.requests[s.request].reply) &&
          s.identity === r.send.identity &&
          s.seq > r.send.seq &&
          s.at < r.send.at + latency
      )
    ),
    STATES.failedDuringRefresh
  );
  add(
    refreshes.some(
      (r) => r.send.body !== null && JSON.stringify(JSON.parse(r.send.body)) === recordedBody
    ),
    STATES.recorded
  );
  add(
    refreshes.some((r) => r.source !== undefined && plan.requests[r.source].ordinal >= 1),
    STATES.laterRequest
  );
  add(
    refreshes.some((r) => r.send.identity === 3),
    STATES.secondAccount
  );
  add(plan.history.ttl === "1h" && refreshes.length > 0, STATES.hourRefresh);
  return states;
}

export function reached(plan: Plan, trace: readonly Observation[], expected: Expected): string[] {
  return [
    ...new Set([
      ...expected.waits.flatMap((wait) => waitStates(plan, wait)),
      ...eventStates(plan),
      ...traceStates(plan, trace),
    ]),
  ];
}

/** A step list as [kind, ms after the previous step, fields]; `inMs` is a heartbeat's delay. */
type Script = [StepKind, number, (Partial<Step> & { dueInMs?: number })?][];

/** Splits a delay into whole TTLs plus a rest, within the step arbitrary's bounds. */
function split(ttl: Ttl, ms: number): [number, number] {
  const ttls = Math.min(45, Math.floor(ms / TTL_MS[ttl]));
  return [ttls, ms - ttls * TTL_MS[ttl]];
}

/** A history from a script, with the generated base's sizes unless `fields` replaces them. */
export function built(
  base: History,
  fields: Partial<Omit<History, "steps">>,
  script: Script
): History {
  const history = { ...base, refreshReplies: [], ...fields };
  return {
    ...history,
    steps: script.map(([kind, afterMs, { dueInMs = 0, ...rest } = {}]) => {
      const [afterTtls, afterRest] = split(history.ttl, afterMs);
      const [inTtls, inRest] = split(history.ttl, dueInMs);
      return { ...step(kind, afterRest, rest), afterTtls, inTtls, inMs: inRest };
    }),
  };
}

const FIVE = TTL_MS["5m"];
const STRIDE_5M = FIVE - MARGIN_MS;
/** Opus at 5m, no tail: a refresh is 1/25 of a rewrite, the cap 25 refreshes. */
const exact = { ttl: "5m", tailTokens: 0 } as const;
/** The horizon of a 5m Opus prefix with no tail: 25 refreshes past its expiry. */
const HORIZON_5M = FIVE + 25 * STRIDE_5M;
const turnWaits = (wakeAfterMs: number, first: Partial<Step> = {}): Script => [
  ["request", 0, first],
  ["request", wakeAfterMs],
];
const heartbeatWaits = (dueInMs: number, mode: HeartbeatMode = "normal"): Script => [
  ["request", 0],
  ["turn-end", 1],
  ["heartbeat", 1, { dueInMs: dueInMs - 2, mode }],
];

export interface Construction {
  name: string;
  enters: string[];
  build: (base: History) => History;
}

export const HISTORIES: Construction[] = [
  {
    name: "a turn waits past the TTL",
    enters: [STATES.turnPastTtl],
    build: (base) => built(base, exact, turnWaits(FIVE + 60_000)),
  },
  {
    name: "a child waits past the TTL",
    enters: [STATES.childPastTtl],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1],
        ["child-start", 1],
        ["child-settle", FIVE + 60_000],
        ["request", 0],
      ]),
  },
  {
    name: "a monitor waits past the TTL",
    enters: [STATES.monitorPastTtl],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1],
        ["monitor-arm", 1],
        ["monitor-stop", 2 * FIVE],
        ["request", 0],
      ]),
  },
  {
    name: "a 1h turn waits past the TTL",
    enters: [STATES.hourPastTtl, STATES.hourRefresh],
    build: (base) => built(base, { ttl: "1h", tailTokens: 0 }, turnWaits(TTL_MS["1h"] + 60_000)),
  },
  {
    name: "a 1h turn waits a day",
    enters: [STATES.hourPastTtl, STATES.hourDayLater],
    build: (base) => built(base, { ttl: "1h", tailTokens: 0 }, turnWaits(30 * TTL_MS["1h"])),
  },
  {
    name: "a wake just before the horizon",
    enters: [STATES.beforeHorizon],
    build: (base) => built(base, exact, turnWaits(HORIZON_5M - 1)),
  },
  {
    name: "a wake at the horizon",
    enters: [STATES.atHorizon],
    build: (base) => built(base, exact, turnWaits(HORIZON_5M)),
  },
  {
    name: "a wake at the window",
    enters: [STATES.withinTtl, STATES.atWindow],
    build: (base) => built(base, exact, turnWaits(STRIDE_5M)),
  },
  {
    name: "a wake at expiry",
    enters: [STATES.atExpiry],
    build: (base) => built(base, exact, turnWaits(FIVE)),
  },
  {
    name: "a wake during a refresh",
    enters: [STATES.duringRefresh],
    build: (base) =>
      built(base, { ...exact, refreshLatencyMs: 25_000 }, turnWaits(STRIDE_5M + 1000)),
  },
  {
    name: "a lost request during a refresh",
    enters: [STATES.duringRefresh, STATES.failedDuringRefresh, STATES.lostInWait],
    build: (base) =>
      built(base, { ...exact, refreshLatencyMs: 25_000 }, [
        ["request", 0],
        ["request", STRIDE_5M + 1, { reply: "lost" }],
        ["request", FIVE + 30_000],
      ]),
  },
  {
    name: "a refused request during a refresh",
    enters: [STATES.duringRefresh, STATES.failedDuringRefresh, STATES.rejectedInWait],
    build: (base) =>
      built(base, { ...exact, refreshLatencyMs: 25_000 }, [
        ["request", 0],
        ["request", STRIDE_5M + 1, { reply: "rejected" }],
        ["request", FIVE + 30_000],
      ]),
  },
  {
    name: "a lost request after a refresh",
    enters: [STATES.lostInWait],
    build: (base) =>
      built(base, { ...exact, refreshLatencyMs: 0 }, [
        ["request", 0],
        ["request", STRIDE_5M + 10_000, { reply: "lost" }],
        ["request", FIVE + 20_000],
      ]),
  },
  {
    name: "the cap reached across a lost request during a refresh",
    enters: [STATES.capReached, STATES.duringRefresh, STATES.failedDuringRefresh],
    build: (base) =>
      built(base, { ...exact, refreshLatencyMs: 25_000 }, [
        ["request", 0],
        ["request", STRIDE_5M + 1, { reply: "lost" }],
      ]),
  },
  {
    name: "a bridged heartbeat",
    enters: [STATES.bridged],
    build: (base) => built(base, exact, heartbeatWaits(1_000_000)),
  },
  {
    name: "a heartbeat due before expiry",
    enters: [STATES.beforeExpiry],
    build: (base) => built(base, exact, heartbeatWaits(STRIDE_5M + 15_000)),
  },
  {
    name: "bridging costs one rewrite",
    enters: [STATES.bridgeEqualsRewrite],
    build: (base) => built(base, exact, heartbeatWaits(FIVE + 24 * STRIDE_5M)),
  },
  {
    name: "bridging costs just under one rewrite",
    enters: [STATES.bridged, STATES.bridgeUnderRewrite],
    build: (base) => built(base, exact, heartbeatWaits(FIVE + 24 * STRIDE_5M - 1)),
  },
  {
    name: "a heartbeat that compacts",
    enters: [STATES.compactHeartbeat],
    build: (base) => built(base, exact, heartbeatWaits(1_000_000, "compact")),
  },
  {
    name: "a heartbeat that resets",
    enters: [STATES.resetHeartbeat],
    build: (base) => built(base, exact, heartbeatWaits(1_000_000, "reset")),
  },
  {
    name: "an idle wait",
    enters: [STATES.idle],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1000],
        ["request", 3 * FIVE],
      ]),
  },
  {
    name: "pending ends mid-wait",
    enters: [STATES.pendingEnds],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1],
        ["child-start", 1],
        ["child-settle", 1_000_000],
      ]),
  },
  {
    name: "the cap reached in a turn",
    enters: [STATES.capReached],
    build: (base) => built(base, exact, [["request", 0]]),
  },
  {
    name: "the cap reached with an uncached tail",
    enters: [STATES.capReached, STATES.capWithTail],
    build: (base) =>
      built(base, { ttl: "5m", prefixTokens: 1000, tailTokens: 64 }, [["request", 0]]),
  },
  {
    name: "the cap reached after a cancelled reply",
    enters: [STATES.capReached, STATES.capAfterCancel],
    build: (base) => built(base, exact, [["request", 0, { reply: "cancelled" }]]),
  },
  {
    name: "a request refused after its prefix expired",
    enters: [STATES.refusedAfterExpiry],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1000],
        ["request", 2 * FIVE, { reply: "rejected" }],
      ]),
  },
  {
    name: "a request refused at its prefix's expiry",
    enters: [STATES.refusedAtExpiry],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1000],
        ["request", FIVE - 1000, { reply: "lost" }],
      ]),
  },
  {
    name: "a heartbeat past the horizon",
    enters: [STATES.heartbeatPastHorizon],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["turn-end", 1],
        ["child-start", 1],
        ["heartbeat", 1, { dueInMs: HORIZON_5M + 60_000 - 3 }],
        ["child-settle", HORIZON_5M - 50_000 - 3],
      ]),
  },
  {
    name: "a refused refresh",
    enters: [STATES.refusedRefresh],
    build: (base) =>
      built(base, { ...exact, refreshReplies: ["refused"] }, turnWaits(FIVE + 60_000)),
  },
  {
    name: "a lost refresh",
    enters: [STATES.lostRefresh],
    build: (base) => built(base, { ...exact, refreshReplies: ["lost"] }, turnWaits(FIVE + 60_000)),
  },
  {
    name: "refresh replies without usage",
    enters: [STATES.bareReply, STATES.minimalReply],
    build: (base) =>
      built(
        base,
        { ...exact, refreshReplies: ["bare", "minimal", "recorded"] },
        turnWaits(4 * STRIDE_5M + 60_000)
      ),
  },
  {
    name: "a rejected request in a wait",
    enters: [STATES.rejectedInWait],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { reply: "rejected" }],
        ["request", FIVE - 40_000],
      ]),
  },
  {
    name: "a lost request in a wait",
    enters: [STATES.lostInWait],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { reply: "lost" }],
        ["request", FIVE - 40_000],
      ]),
  },
  {
    name: "a cancelled reply waits",
    enters: [STATES.cancelledSource],
    build: (base) =>
      built(base, exact, turnWaits(FIVE + 60_000, { reply: "cancelled", chunk: 64 })),
  },
  {
    name: "an abandoned reply waits",
    enters: [STATES.abandonedSource],
    build: (base) => built(base, exact, turnWaits(FIVE + 60_000, { reply: "abandoned" })),
  },
  {
    name: "an errored reply waits",
    enters: [STATES.erroredSource],
    build: (base) => built(base, exact, turnWaits(FIVE + 60_000, { reply: "errored" })),
  },
  {
    name: "a message_start in 3-character chunks",
    enters: [STATES.chunkedStart],
    build: (base) => built(base, exact, turnWaits(FIVE + 60_000, { chunk: 3 })),
  },
  {
    name: "a side request in a wait",
    enters: [STATES.sideInWait],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["side", 100_000],
        ["request", FIVE - 40_000],
      ]),
  },
  {
    name: "a compaction in a wait",
    enters: [STATES.compaction],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["compaction", 100_000],
        ["request", 400_000],
      ]),
  },
  {
    name: "a compaction while a reply streams",
    enters: [STATES.compactionWhileStreaming],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { growth: 100 }],
        ["compaction", 0],
        ["request", 400_000],
      ]),
  },
  {
    name: "a compaction while a reply streams, then a refused request",
    enters: [STATES.compactionWhileStreaming, STATES.compactionThenRefused],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { growth: 100 }],
        ["compaction", 0],
        ["request", 50_000, { reply: "rejected" }],
      ]),
  },
  {
    name: "a context replacement in a wait",
    enters: [STATES.contextReplaced],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["context-replaced", 100_000],
        ["request", 400_000],
      ]),
  },
  {
    name: "a model switch",
    enters: [STATES.modelSwitch],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { identity: 1 }],
      ]),
  },
  {
    name: "an endpoint switch",
    enters: [STATES.endpointSwitch],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { identity: 2 }],
      ]),
  },
  {
    name: "a route switch",
    enters: [STATES.routeSwitch, STATES.secondAccount],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { identity: 3 }],
      ]),
  },
  {
    name: "a rejected switch",
    enters: [STATES.modelSwitch, STATES.rejectedSwitch],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 100_000, { identity: 1, reply: "rejected" }],
      ]),
  },
  {
    name: "the recorded exchange",
    enters: [STATES.turnPastTtl, STATES.recorded],
    build: (base) =>
      built(
        base,
        {
          ttl: "5m",
          prefixTokens: fixture.realReply.usageStart.cache_creation_input_tokens,
          tailTokens: fixture.realReply.usageStart.input_tokens,
          refreshLatencyMs: 1000,
        },
        turnWaits(FIVE + 60_000)
      ),
  },
  {
    name: "a later request's refresh",
    enters: [STATES.turnPastTtl, STATES.laterRequest],
    build: (base) =>
      built(base, exact, [
        ["request", 0],
        ["request", 60_000, { growth: 500 }],
        ["request", FIVE + 60_000],
      ]),
  },
];

/** The constructions that enter any of `states`, each declaring only those. */
export const declaring = (states: readonly string[]): Construction[] =>
  HISTORIES.filter((history) => history.enters.some((state) => states.includes(state))).map(
    (history) => ({
      ...history,
      enters: history.enters.filter((state) => states.includes(state)),
    })
  );

// ---------------------------------------------------------------------------------------------
// Wrong answers for the calibrations: traces corrupted the way a broken keep-warm would send.
// ---------------------------------------------------------------------------------------------

const timeOf = (plan: Plan, observation: Observation): number => {
  const value = observation.value as { at?: number; index?: number };
  if (observation.checkpoint === "event") return plan.events[value.index!].at;
  return value.at ?? Number.POSITIVE_INFINITY;
};
const seqOf = (observation: Observation) => (observation.value as { seq?: number }).seq ?? 0;

/** The trace with one more send, placed by time after everything at or before it. */
export function withSend(
  trace: readonly Observation[],
  plan: Plan,
  send: Omit<Send, "seq">
): Observation[] {
  const position = trace.filter((o) => timeOf(plan, o) <= send.at).length;
  const before = trace.slice(0, position);
  const seq = (before.length === 0 ? 0 : seqOf(before[before.length - 1])) + 0.5;
  return [...before, { checkpoint: "send", value: { ...send, seq } }, ...trace.slice(position)];
}

/** A refresh as production should build it, of the last accepted request `identity` sent before `at`. */
export function refreshOf(
  trace: readonly Observation[],
  plan: Plan,
  at: number,
  identity = 0
): Omit<Send, "seq"> {
  const source = sendsOf(trace)
    .filter(
      (s) =>
        s.kind === "real" &&
        s.identity === identity &&
        s.at <= at &&
        s.request !== null &&
        accepted(plan.requests[s.request].reply)
    )
    .at(-1)!;
  return {
    ...source,
    at,
    kind: "refresh",
    request: null,
    body: JSON.stringify({
      ...(JSON.parse(source.body!) as object),
      max_tokens: 0,
      stream: false,
    }),
    headers: headersWithout(source.headers, DEVTOOLS_HEADERS),
    reply: "recorded",
    replyUsage: null,
  };
}

/** The trace with every refresh send replaced by `f`'s result (dropped when it returns undefined). */
export function mapRefreshes(
  trace: readonly Observation[],
  f: (send: Send) => Send | undefined
): Observation[] {
  return trace.flatMap((o) => {
    if (o.checkpoint !== "send" || (o.value as Send).kind !== "refresh") return [o];
    const send = f(o.value as Send);
    return send === undefined ? [] : [{ checkpoint: "send", value: send }];
  });
}

/** The window start of the plan's first request. */
export const firstWindow = (plan: Plan) => plan.requests[0].at + plan.ttlMs - MARGIN_MS;
export { MARGIN_MS };
