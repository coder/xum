/**
 * This oracle owns the prompt-cache keep-warm promise: while a workspace waits for a wake it can
 * predict, its Anthropic cache entry is still alive when that wake's request starts, for at most
 * one rewrite's cost, and no refresh leaves for nothing or for a stale prefix. It is checked on
 * the requests that leave the real fetch chain, and owns `promptCacheKeepWarm/policy.ts` and
 * `promptCacheKeepWarm/promptCacheKeepWarm.ts`.
 *
 * ```ts
 * request at 0:00, a tool runs, next request at 6:00 // → it reads the 5m cache entry
 * request at 0:00, the turn ends, nothing pending // → no request leaves until the user's
 * request at 0:00, the turn never ends // → refreshes stop at one rewrite's cost
 * request at 0:00, only a heartbeat due at 1:53:00 // → no refresh: 25 reads cost one write
 * a refresh // → the last request's body with max_tokens 0 and stream false, same URL, headers and fetch
 * compaction, clear, rollover, a model switch, archive // → the old prefix is never sent again
 * ```
 *
 * Why is a refresh at 4:30 cheaper than a wake at 5:01? Anthropic counts an entry's life from the
 * start of the last request that read or wrote it, and a read renews it at the read price, which
 * is 1/25 of the 5m write price for Opus. A wake 1 ms past the TTL pays the whole prefix again.
 *
 * Three parts make the behavior. The capture keeps a workspace's last accepted request as it left
 * the Anthropic cache wrapper, and the entry it left: the window opens a margin (30 s) before that
 * entry expires. The wait reads what will wake the workspace: a turn in progress (a tool runs
 * inside it), a live child task, workspace turn or workflow run, an armed monitor (wakes at no
 * known time), or only a heartbeat (a known time). The cap is ski rental: a wait spends at most
 * one rewrite of its prefix at its TTL's write price, and the horizon is where the last refresh
 * the cap allows expires.
 *
 * For every wait during which a predictable wake is pending, if the wake's first request starts
 * before the spend cap stops refreshing, it finds the cache entry alive ("warm at wake"). For
 * every idle period with nothing pending, no refresh is sent ("no refresh without a pending
 * wake"). For every wait, refreshes stop before their total cost exceeds one full rewrite of that
 * prefix ("spend cap"). When the only pending wake is a heartbeat, refresh only if bridging to it
 * costs less than one rewrite, and never for a compact or reset heartbeat ("known wake time"). A
 * refresh is the last sent request body for that prefix with only max_tokens set to 0 and stream
 * set to false, every other byte as sent, through the same fetch chain ("refresh body"); Anthropic
 * refuses max_tokens 0 on a stream ("stream cannot be true when max_tokens is 0"). After a
 * compaction, a context-epoch change, a model, route or endpoint switch, or archive or removal,
 * the old prefix is never refreshed ("stale prefixes stay cold"). The edges: a wake at the window
 * races the refresh timer; a wake 1 ms before the horizon is owed a warm entry, one at the horizon
 * is not; a heartbeat whose bridge costs exactly one rewrite gets no refresh; a refused or lost
 * request mid-wait touches no entry, so the prefix before it stays the one to keep. A broken law
 * shows as a full-price cache write on a wake, or as headless spend with nothing to show for it.
 *
 * The model is one simulator of Anthropic's cache per lineage (one identity's requests in one
 * context epoch): an entry is alive while less than its TTL has passed since the start of the last
 * accepted request or refresh that read or wrote it. It reads the pending wakes from the history's
 * events alone and judges outcomes: which wake was warm, which refresh left while nothing was
 * pending, what the refreshes of a wait billed, how a refresh body differs from its source. The
 * driver runs the real service and policy on a virtual clock, with each identity's real Anthropic
 * cache wrapper around the capture around a fake network that records every request and answers
 * with the recorded exchange's shapes (tests/oracles/promptCacheKeepWarm.fixture.json, prompt text
 * replaced). The histories place requests, turn ends, children, monitors, heartbeats, compactions,
 * context replacements and identity switches at whole TTLs plus offsets, so one shape reaches the
 * window, expiry and the horizon at 5m and 1h; constructions pin each edge.
 *
 * Limits. A parent's follow-up to an idle sub-agent is not predictable by the child. The margin is
 * a chosen constant, not measured. The gateway billing refreshes at the read rate is assumed, not
 * seen on a bill; the 1h refresh is documented, only the 5m one was observed. A wait with a refused
 * or lost refresh owes no warm wake: the service never retries one. The wait is read when a refresh
 * comes due, so a wake that becomes pending after its window opened is not judged, nor is a wake
 * at a known time whose bridge costs one rewrite or more. A superseded refresh is not aborted: its
 * reply is billed and recorded. Replies that stream past the window, fail before their first event,
 * or lack message_start usage are not generated; archive and removal are driven as the same forget
 * as a context replacement, and goal continuations and auto-retries are not wakes.
 */

import { oracleProperty } from "@tanstack/oracles";
import {
  CACHING_DOC,
  checkKnownWakeTime,
  checkNoRefreshWithoutWake,
  checkRefreshBody,
  checkSpendCap,
  checkStalePrefixes,
  checkWarmAtWake,
  DECISION,
  declaring,
  drive,
  firstWindow,
  historyArb,
  KNOWN_WAKE_TIME,
  MARGIN_MS,
  mapRefreshes,
  measuredBesides,
  model,
  NO_REFRESH_WITHOUT_WAKE,
  reached,
  RECORDED,
  REFRESH_BODY,
  refreshOf,
  resolve,
  SPEND_CAP,
  spendsOf,
  sendsOf,
  STALE_PREFIXES,
  STATES,
  WARM_AT_WAKE,
  withSend,
} from "./promptCacheKeepWarmModel";

const WIRE = `${CACHING_DOC}: a cache read refreshes the entry at no extra cost, and its lifetime counts from the start of the request that reads or writes it; max_tokens 0 reads the prompt and writes or reads the cache, with stop_reason "max_tokens" and empty content. ${RECORDED}`;
const SHARED = {
  runs: 30,
  fixedSeeds: [1],
  bases: 2,
} as const;
const shared = {
  timeout: 300_000,
  resolve,
  model,
  reached,
  driver: drive,
} as const;

/** Every send of the trace but the refreshes, which `f` maps (or drops). */
const refreshBodies =
  (f: (body: Record<string, unknown>) => Record<string, unknown>) =>
  (trace: Parameters<typeof mapRefreshes>[0]) =>
    mapRefreshes(trace, (send) => ({
      ...send,
      body: JSON.stringify(f(JSON.parse(send.body!) as Record<string, unknown>)),
    }));

const warmStates = [
  STATES.withinTtl,
  STATES.atWindow,
  STATES.atExpiry,
  STATES.turnPastTtl,
  STATES.childPastTtl,
  STATES.monitorPastTtl,
  STATES.hourPastTtl,
  STATES.hourDayLater,
  STATES.beforeHorizon,
  STATES.atHorizon,
  STATES.duringRefresh,
  STATES.failedDuringRefresh,
  STATES.bridged,
  STATES.beforeExpiry,
  STATES.bridgeUnderRewrite,
  STATES.rejectedInWait,
  STATES.lostInWait,
  STATES.cancelledSource,
  STATES.abandonedSource,
  STATES.erroredSource,
  STATES.chunkedStart,
  STATES.sideInWait,
  STATES.refusedRefresh,
  STATES.laterRequest,
];
oracleProperty({
  id: "prompt-cache-keep-warm-warm-at-wake",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "For every wait during which a predictable wake is pending, if the wake's first request starts before the spend cap stops refreshing, it finds the cache entry alive (alive = less than TTL since the start of the last request or refresh for that prefix).",
    authority: `${DECISION}: law 1, with a turn in progress (between a step's reply and the next step's request) counting as a pending wake. ${WIRE}.`,
    limits:
      "A wake at no known time is owed a warm entry when a wake stayed pending from the window to it; a heartbeat is owed one when it alone stayed pending and bridging to it costs less than one rewrite. A wait with a refused or lost refresh owes nothing (the service stops refreshing it). Waits whose wake became pending after the window opened are not judged.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: warmStates,
    measured: measuredBesides(warmStates),
    constructed: declaring(warmStates),
  },
  ...shared,
  check: (plan, trace, expected) => checkWarmAtWake(plan, trace, expected),
  calibrations: [
    {
      name: "the refreshes dropped",
      law: WARM_AT_WAKE,
      history: { constructed: "a turn waits past the TTL" },
      corrupt: (trace) => mapRefreshes(trace, () => undefined),
    },
    {
      name: "a refresh 1 ms past expiry",
      law: WARM_AT_WAKE,
      history: { constructed: "a wake at expiry" },
      corrupt: (trace, plan) => {
        const late = refreshOf(trace, plan, firstWindow(plan) + MARGIN_MS + 1);
        return withSend(
          mapRefreshes(trace, () => undefined),
          plan,
          late
        );
      },
    },
  ],
});

const idleStates = [STATES.idle, STATES.pendingEnds];
oracleProperty({
  id: "prompt-cache-keep-warm-no-refresh-without-a-wake",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "For every idle period with nothing pending (no live child task/workspace turn/workflow run, no armed bash monitor, no due heartbeat, no turn in progress), no refresh is sent.",
    authority: `${DECISION}: law 2.`,
    limits:
      "Pending is read at the instant a refresh leaves; at an instant where events change it, any state the instant shows is accepted.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: idleStates,
    measured: measuredBesides(idleStates),
    constructed: declaring(idleStates),
  },
  ...shared,
  check: (plan, trace) => checkNoRefreshWithoutWake(plan, trace),
  calibrations: [
    {
      name: "a refresh while idle",
      law: NO_REFRESH_WITHOUT_WAKE,
      history: { constructed: "an idle wait" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
  ],
});

const capStates = [
  STATES.capReached,
  STATES.capWithTail,
  STATES.capAfterCancel,
  STATES.refusedAfterExpiry,
  STATES.refusedAtExpiry,
  STATES.heartbeatPastHorizon,
  STATES.bareReply,
  STATES.minimalReply,
  STATES.refusedRefresh,
  STATES.lostRefresh,
  STATES.duringRefresh,
  STATES.failedDuringRefresh,
  STATES.hourRefresh,
];
oracleProperty({
  id: "prompt-cache-keep-warm-spend-cap",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "For every wait, refreshes stop before their total cost exceeds one full rewrite of that prefix at its TTL's write price (ski rental).",
    authority: `${DECISION}: law 3; the spend Xum records for each refresh is the usage its reply billed. ${WIRE}. Prices: models-extra.ts list prices for Opus 5.5 and Haiku 5.5.`,
    limits:
      "A refresh is costed as the simulator bills it: the prefix at the read price plus the uncached tail on a live entry, a rewrite plus the tail on an expired one, nothing when refused or lost. The gateway's billing of refreshes at the read rate is assumed.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: capStates,
    measured: measuredBesides(capStates),
    constructed: declaring(capStates),
  },
  ...shared,
  check: (plan, trace) => checkSpendCap(plan, trace),
  calibrations: [
    {
      name: "one refresh past the cap",
      law: SPEND_CAP,
      difference: "over one rewrite",
      history: { constructed: "the cap reached in a turn" },
      corrupt: (trace, plan) => {
        const last = sendsOf(trace)
          .filter((send) => send.kind === "refresh")
          .at(-1)!;
        const { seq: _seq, ...extra } = last;
        return withSend(trace, plan, { ...extra, at: last.at + plan.ttlMs - MARGIN_MS });
      },
    },
    {
      name: "the recorded spend one token off",
      law: SPEND_CAP,
      difference: "recorded refresh spend",
      history: { constructed: "refresh replies without usage" },
      corrupt: (trace) => {
        const last = spendsOf(trace).at(-1)!;
        return trace.map((o) =>
          o.value === last
            ? {
                ...o,
                value: {
                  ...last,
                  usage: { ...last.usage, inputTokens: last.usage.inputTokens + 1 },
                },
              }
            : o
        );
      },
    },
  ],
});

const knownStates = [
  STATES.bridged,
  STATES.beforeExpiry,
  STATES.bridgeEqualsRewrite,
  STATES.bridgeUnderRewrite,
  STATES.compactHeartbeat,
  STATES.resetHeartbeat,
  STATES.heartbeatPastHorizon,
];
oracleProperty({
  id: "prompt-cache-keep-warm-known-wake-time",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "When the only pending wake has a known time (heartbeat), refresh only if bridging to it costs less than one rewrite; never for a heartbeat whose context mode is compact or reset.",
    authority: `${DECISION}: law 4; a compact or reset heartbeat rebuilds the prompt, so it reads no cached prefix. ${WIRE}.`,
    limits:
      "Bridging counts the refreshes that keep the entry alive to the heartbeat, each sent a margin before the entry's expiry; a heartbeat due before expiry needs none, so a refresh in the margin before it is allowed.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: knownStates,
    measured: measuredBesides(knownStates),
    constructed: declaring(knownStates),
  },
  ...shared,
  check: (plan, trace) => checkKnownWakeTime(plan, trace),
  calibrations: [
    {
      name: "a refresh for a heartbeat that compacts",
      law: KNOWN_WAKE_TIME,
      history: { constructed: "a heartbeat that compacts" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
    {
      name: "a refresh when bridging costs one rewrite",
      law: KNOWN_WAKE_TIME,
      history: { constructed: "bridging costs one rewrite" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
  ],
});

const bodyStates = [
  STATES.recorded,
  STATES.laterRequest,
  STATES.secondAccount,
  STATES.hourRefresh,
  STATES.rejectedInWait,
  STATES.lostInWait,
  STATES.failedDuringRefresh,
];
oracleProperty({
  id: "prompt-cache-keep-warm-refresh-body",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "A refresh is the last sent request body for that prefix with only max_tokens set to 0 and stream set to false; every other field byte-identical, sent through the same fetch chain (so the Coder route keeps fresh auth). Its happy-path test is fed by the recorded real exchange (q1v / q2 fixtures), not invented provider input.",
    authority: `${DECISION}: law 5; the DevTools step headers belong to the request's own step and are not resent. ${WIRE}: the refresh of the recorded body was accepted with stop_reason "max_tokens" and a cache read of the whole prefix, and the same body with stream true was refused with 400.`,
    limits:
      "Same fetch chain is checked as the same inner fetch (the identity's network), method, URL and headers; the Coder route's per-call auth is not driven here.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: bodyStates,
    measured: measuredBesides(bodyStates),
    constructed: declaring(bodyStates),
  },
  ...shared,
  check: (plan, trace) => checkRefreshBody(plan, trace),
  calibrations: [
    {
      name: "a refresh that streams",
      law: REFRESH_BODY,
      history: { constructed: "the recorded exchange" },
      corrupt: refreshBodies((body) => ({ ...body, stream: true })),
    },
    {
      name: "a refresh that keeps max_tokens",
      law: REFRESH_BODY,
      history: { constructed: "the recorded exchange" },
      corrupt: refreshBodies((body) => ({ ...body, max_tokens: 128_000 })),
    },
    {
      name: "a refresh with its fields reordered",
      law: REFRESH_BODY,
      history: { constructed: "the recorded exchange" },
      corrupt: refreshBodies(({ max_tokens, ...rest }) => ({ ...rest, max_tokens })),
    },
    {
      name: "a refresh with the DevTools step header",
      law: REFRESH_BODY,
      history: { constructed: "the recorded exchange" },
      corrupt: (trace) =>
        mapRefreshes(trace, (send) => ({
          ...send,
          headers: [...send.headers, ["x-mux-devtools-step-id", "step-0"] as [string, string]].sort(
            ([a], [b]) => a.localeCompare(b)
          ),
        })),
    },
  ],
});

const staleStates = [
  STATES.compaction,
  STATES.compactionWhileStreaming,
  STATES.compactionThenRefused,
  STATES.contextReplaced,
  STATES.modelSwitch,
  STATES.endpointSwitch,
  STATES.routeSwitch,
  STATES.rejectedSwitch,
  STATES.compactHeartbeat,
  STATES.resetHeartbeat,
];
oracleProperty({
  id: "prompt-cache-keep-warm-stale-prefixes",
  owns: [
    "src/node/services/promptCacheKeepWarm/policy.ts",
    "src/node/services/promptCacheKeepWarm/promptCacheKeepWarm.ts",
  ],
  law: {
    statement:
      "After a compaction, a context-epoch change (clear, start here, rollover), a model/route/endpoint switch, or workspace archive/removal, the old prefix is never refreshed.",
    authority: `${DECISION}: law 6; a request of another model, endpoint or route reaches another cache entry (the prompt-cache prefix monitor keys its baselines the same way), and a compaction's own requests are never captured.`,
    limits:
      "Archive, removal, clear, start here and rollover reach the service as the same forget, driven as one context replacement. A switch request that Anthropic refused still ends the old prefix's wait.",
  },
  histories: {
    arbitrary: historyArb,
    ...SHARED,
    states: staleStates,
    measured: measuredBesides(staleStates),
    constructed: declaring(staleStates),
  },
  ...shared,
  check: (plan, trace) => checkStalePrefixes(plan, trace),
  calibrations: [
    {
      name: "a refresh after a compaction",
      law: STALE_PREFIXES,
      history: { constructed: "a compaction in a wait" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
    {
      name: "a refresh after a context replacement",
      law: STALE_PREFIXES,
      history: { constructed: "a context replacement in a wait" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
    {
      name: "a refresh after a model switch",
      law: STALE_PREFIXES,
      history: { constructed: "a model switch" },
      corrupt: (trace, plan) => withSend(trace, plan, refreshOf(trace, plan, firstWindow(plan))),
    },
  ],
});
