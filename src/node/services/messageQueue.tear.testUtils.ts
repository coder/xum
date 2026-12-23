// Shared by the MessageQueue tear property tests (messageQueue.*.tear.test.ts): a table of send kinds built as data,
// the real add() arguments with tagged callbacks, and what a dispatch must carry given the sends in it. The expected
// values restate tests' rules (the MessageQueue docblocks and the laws its oracle stated); nothing here decides which
// sends share an entry, which the tests read off each dispatch (its tokens and file names).
import { AGENT_PEER_MESSAGE_DEDUPE_PREFIX } from "@/constants/agentMessaging";
import { GOAL_CONTINUATION_KIND } from "@/constants/goals";
import { MessageQueue } from "@/node/services/messageQueue";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Mode = "tool-end" | "turn-end";
export type Hook =
  | "onAccepted"
  | "onAcceptedPreStreamFailure"
  | "onCanceled"
  | "cancelSignal"
  | "cancelState"
  | "admissionStale"
  | "turnAdmission"
  | "compactionStale";
export interface Id {
  id: string;
  digest: string;
  unpublished?: true;
}
export interface Corr {
  taskHandleId: string;
  ownerWorkspaceId: string;
  turnId: string;
}

export interface Send {
  n: number;
  kind: string;
  author: "user" | "backend";
  /** The seal list (addInternal incomingIsSealed / law turn-bound-sends-own-their-turn) names this send. */
  sealing: boolean;
  message: string;
  options?: Record<string, Json>;
  /** JSON part of the internal options; undefined = add() gets no internal argument. */
  internal?: Record<string, Json>;
  hooks: Hook[];
  key?: string;
  /** addOnce instead of add (also used without a key). */
  once?: boolean;
  /** Texts the user typed (QueueEntry.authoredMessages: authoredText, else the message). */
  typed: string[];
  /** Typed command a restore shows for this send (class docblock; D3). */
  command?: string;
  /** Files only a restore gives back (a /compact's follow-up). */
  restoreFiles?: Json[];
  restoreReviews?: Json[];
  corr?: Corr;
  peer?: boolean;
}

export const tokenOf = (n: number) => `<t${n}>`;
export const fileOf = (name: string, n: number) => ({
  url: `data:image/png;base64,${name}${n}`,
  mediaType: "image/png",
  filename: `${name}${n}.png`,
});
export const reviewOf = (name: string, n: number) => ({
  filePath: `src/${name}${n}.ts`,
  lineRange: "+1",
  selectedCode: "x",
  userNote: `note ${name}${n}`,
});
/** Authoring times that are not monotone in send order, so "the newest" differs from "the last". */
export const authoredAt = (n: number) => 1000 + ((n * 7) % 5) * 10;
const opts = (n: number, extra: Record<string, Json> = {}) => ({
  model: `model-${n}`,
  agentId: "exec",
  thinkingLevel: "medium",
  ...extra,
});
const normal = (n: number, extra: Record<string, Json> = {}) => ({
  type: "normal",
  requestedModel: `model-${n}`,
  ...extra,
});
// A composer send launches its turn: the user's route marks it (launchToolPolicy.ts).
const MANUAL = (n: number) => ({
  acceptanceOrigin: "manual",
  launchesTurn: true,
  authoredAtMs: authoredAt(n),
});
const HIDDEN = (n: number) => ({
  acceptanceOrigin: "automatic",
  synthetic: true,
  agentInitiated: true,
  authoredAtMs: authoredAt(n),
});
export const PEER_TRIGGER = { fromWorkspaceId: "peer-ws", relationship: "sibling" };
export const CORRS: Corr[] = [
  { taskHandleId: "h0", ownerWorkspaceId: "o0", turnId: "turn0" },
  { taskHandleId: "h0", ownerWorkspaceId: "o0", turnId: "turn1" },
  { taskHandleId: "h0", ownerWorkspaceId: "o1", turnId: "turn0" },
  { taskHandleId: "h1", ownerWorkspaceId: "o0", turnId: "turn0" },
];
export const KEYS = ["k1", "p0:a", "p0:b", "p1:a", `${AGENT_PEER_MESSAGE_DEDUPE_PREFIX}x`];

type Build = (n: number, v: number) => Omit<Send, "n" | "kind">;
const user = (
  n: number,
  meta: Json | undefined,
  extra: Record<string, Json> = {},
  rest: Partial<Send> = {}
): Omit<Send, "n" | "kind"> => ({
  author: "user",
  sealing: false,
  message: tokenOf(n),
  options: { ...opts(n, extra), ...(meta === undefined ? {} : { muxMetadata: meta }) },
  internal: MANUAL(n),
  hooks: [],
  typed: [tokenOf(n)],
  ...rest,
});
const back = (
  n: number,
  options: Record<string, Json> | undefined,
  internal: Record<string, Json> = {},
  rest: Partial<Send> = {}
): Omit<Send, "n" | "kind"> => ({
  author: "backend",
  sealing: false,
  message: tokenOf(n),
  options,
  internal: { ...HIDDEN(n), ...internal },
  hooks: [],
  typed: [],
  ...rest,
});
const wsMeta = (c: Corr, extra: Record<string, Json> = {}) => ({
  type: "workspace-turn-task",
  ...c,
  ...extra,
});

/** Every kind, by name. `v` picks a variant (key, correlation, ...) from the action. */
export const KINDS: Record<string, Build> = {
  plain: (n) => user(n, normal(n)),
  padded: (n) => ({ ...user(n, normal(n)), message: `  ${tokenOf(n)}  ` }),
  file: (n) => user(n, normal(n), { fileParts: [fileOf("f", n)] }),
  fileOnly: (n) => ({
    ...user(n, normal(n), { fileParts: [fileOf("f", n)] }),
    message: "",
    typed: [],
  }),
  blankFile: (n) => ({
    ...user(n, normal(n), { fileParts: [fileOf("f", n)] }),
    message: "   ",
    typed: [],
  }),
  review: (n) =>
    user(
      n,
      normal(n, { reviews: [reviewOf("r", n)] }),
      { authoredText: tokenOf(n) },
      { message: `<review r${n}>\n\n${tokenOf(n)}` }
    ),
  // Reviews with no typed text: the message is the formatted review block, the authored text is empty.
  reviewOnly: (n) =>
    user(
      n,
      normal(n, { reviews: [reviewOf("r", n)] }),
      { authoredText: "" },
      { message: `<review r${n} ${tokenOf(n)}>`, typed: [] }
    ),
  reviewNoMeta: (n) => user(n, { reviews: [reviewOf("r", n)] }),
  noMeta: (n) => user(n, undefined),
  blankEmptyFiles: (n) => ({ ...user(n, normal(n), { fileParts: [] }), message: "  ", typed: [] }),
  blank: (n) => ({ ...user(n, normal(n)), message: "   ", typed: [] }),
  bare: (n) => ({
    ...user(n, undefined),
    options: undefined,
    internal: { authoredAtMs: authoredAt(n) },
  }),
  noInternal: (n) => ({ ...user(n, normal(n)), internal: undefined }),
  pause: (n) => user(n, normal(n), { goalInterventionPolicy: "pause" }),
  steer: (n) => user(n, normal(n), { goalInterventionPolicy: "steer" }),
  turnEnd: (n) => user(n, normal(n), { queueDispatchMode: "turn-end" }),
  toolEnd: (n) => user(n, normal(n), { queueDispatchMode: "tool-end" }),
  autoUser: (n) => ({
    ...user(n, normal(n)),
    internal: { acceptanceOrigin: "automatic", authoredAtMs: authoredAt(n) },
  }),
  sharedState: (n) => ({ ...user(n, normal(n)), hooks: ["cancelState"] }),
  ids: (n) => ({
    ...user(n, normal(n)),
    internal: {
      ...MANUAL(n),
      sendIdentities: [
        { id: `s${n}`, digest: `d${n}`, ...(n % 2 === 0 ? { unpublished: true } : {}) },
      ],
    },
  }),
  oneShot: (n) => ({
    ...user(n, normal(n, { rawCommand: `/opus+high ${tokenOf(n)}`, commandPrefix: "/opus+high" }), {
      thinkingLevel: "high",
    }),
    sealing: true,
    command: `/opus+high ${tokenOf(n)}`,
  }),
  compact: (n, v) => {
    const follow = v % 2 === 1;
    const parsed: Record<string, Json> = {
      model: "compact-model",
      maxOutputTokens: 2000,
      ...(follow
        ? {
            followUpContent: {
              text: `<f${n}>`,
              fileParts: [fileOf("cf", n)],
              reviews: [reviewOf("cr", n)],
            },
          }
        : {}),
    };
    const raw = follow ? `/compact\n<f${n}>` : "/compact";
    return {
      ...user(
        n,
        { type: "compaction-request", rawCommand: raw, commandPrefix: "/compact", parsed },
        { agentId: "compact", toolPolicy: [{ regex_match: ".*", action: "disable" }] }
      ),
      message: `Summarize ${tokenOf(n)}.`,
      sealing: true,
      command: raw,
      ...(follow ? { restoreFiles: [fileOf("cf", n)], restoreReviews: [reviewOf("cr", n)] } : {}),
    };
  },
  skill: (n) => ({
    ...user(n, {
      type: "agent-skill",
      rawCommand: `/sk ${tokenOf(n)}`,
      skillName: "sk",
      scope: "project",
    }),
    sealing: true,
    command: `/sk ${tokenOf(n)}`,
  }),
  workflow: (n) => ({
    ...user(n, { type: "workflow-result", rawCommand: `/wf${n}`, runId: `run${n}` }),
    sealing: true,
  }),
  answer: (n) => ({
    ...user(n, normal(n, { askUserQuestionAnswer: { toolCallId: `q${n}` } })),
    sealing: true,
  }),
  mcp: (n) => ({
    ...user(n, normal(n, { mcpPromptRefs: [{ commandKey: `m${n}` }] })),
    sealing: true,
  }),
  inlineSkill: (n) => ({
    ...user(n, normal(n, { agentSkillRefs: [{ skillName: `s${n}` }] })),
    sealing: true,
  }),
  emptyRefs: (n) => user(n, normal(n, { mcpPromptRefs: [], agentSkillRefs: [] })),
  planReview: (n) => ({ ...user(n, { type: "plan-review", recordId: `rec${n}` }), sealing: true }),
  acp: (n) => ({ ...user(n, normal(n), { acpPromptId: `acp${n}` }), sealing: true }),
  sealedFlag: (n) => ({
    ...user(n, normal(n)),
    internal: { ...MANUAL(n), sealed: true },
    sealing: true,
  }),
  userAccepted: (n) => ({ ...user(n, normal(n)), hooks: ["onAccepted"], sealing: true }),
  userSignal: (n) => ({ ...user(n, normal(n)), hooks: ["cancelSignal"], sealing: true }),
  keyedUser: (n, v) => ({
    ...user(n, normal(n)),
    key: KEYS[v % KEYS.length],
    once: true,
    sealing: true,
  }),
  onceNoKey: (n) => ({ ...user(n, normal(n)), once: true }),
  // Backend sends.
  hidden: (n) => back(n, opts(n)),
  hiddenMeta: (n) => back(n, opts(n, { muxMetadata: { type: "normal", displayStatus: `s${n}` } })),
  hiddenBare: (n) => back(n, undefined),
  synthOnly: (n) => back(n, opts(n), { agentInitiated: false }),
  agentOnly: (n) => ({
    ...back(n, opts(n)),
    internal: { agentInitiated: true, authoredAtMs: authoredAt(n) },
  }),
  hiddenTurnEnd: (n) => back(n, opts(n, { queueDispatchMode: "turn-end" })),
  keyedHidden: (n, v) => ({
    ...back(n, opts(n, v % 2 ? { queueDispatchMode: "turn-end" } : {})),
    key: KEYS[v % KEYS.length],
    once: true,
    sealing: true,
    hooks: v % 3 === 2 ? ["onCanceled"] : [],
  }),
  peerMsg: (n) => ({
    ...back(
      n,
      opts(n, {
        muxMetadata: { type: "agent-peer-message", ...PEER_TRIGGER },
        queueDispatchMode: "turn-end",
      })
    ),
    key: `${AGENT_PEER_MESSAGE_DEDUPE_PREFIX}${n}`,
    once: true,
    sealing: true,
    hooks: ["admissionStale"],
  }),
  bashWake: (n) => ({
    ...back(n, opts(n, { muxMetadata: { type: "bash-monitor-wake" } })),
    hooks: ["onAccepted", "cancelSignal", "cancelState"],
    sealing: true,
  }),
  accepted: (n) => ({ ...back(n, opts(n)), hooks: ["onAccepted"], sealing: true }),
  canceled: (n) => ({ ...back(n, opts(n)), hooks: ["onCanceled"], sealing: true }),
  preStream: (n) => ({ ...back(n, opts(n)), hooks: ["onAcceptedPreStreamFailure"], sealing: true }),
  signal: (n) => ({ ...back(n, opts(n)), hooks: ["cancelSignal"], sealing: true }),
  probe: (n) => ({ ...back(n, opts(n)), hooks: ["admissionStale"], sealing: true }),
  wsTurn: (n, v) => ({
    ...back(n, opts(n, { muxMetadata: wsMeta(CORRS[v % 4]) })),
    hooks: ["onCanceled"],
    sealing: true,
    corr: CORRS[v % 4],
  }),
  wsBare: (n, v) => ({
    ...back(n, opts(n, { muxMetadata: wsMeta(CORRS[v % 4]) })),
    sealing: true,
    corr: CORRS[v % 4],
  }),
  wsCont: (n, v) => ({
    ...back(
      n,
      opts(n, {
        muxMetadata: wsMeta(CORRS[v % 4], v >= 3 ? { agentPeerMessageTrigger: PEER_TRIGGER } : {}),
      }),
      { workspaceTurnContinuation: true }
    ),
    hooks: ["onCanceled", "onAcceptedPreStreamFailure"],
    sealing: true,
    corr: CORRS[v % 4],
    peer: v >= 3,
  }),
  wsPromoted: (n, v) => ({
    ...back(n, opts(n, { muxMetadata: wsMeta(CORRS[v % 4]) }), {
      workspaceTurnContinuation: true,
      promoteAheadOfHiddenTurnEnd: true,
    }),
    hooks: ["onCanceled", "onAcceptedPreStreamFailure"],
    sealing: true,
    corr: CORRS[v % 4],
  }),
  promoted: (n) => back(n, opts(n), { promoteAheadOfHiddenTurnEnd: true }),
  promotedTurnEnd: (n) =>
    back(n, opts(n, { queueDispatchMode: "turn-end" }), { promoteAheadOfHiddenTurnEnd: true }),
  partialTurn: (n, v) => {
    const m: Record<string, Json> = {
      type: "workspace-turn-task",
      taskHandleId: "h0",
      ownerWorkspaceId: "o0",
      turnId: "turn0",
    };
    const f = ["taskHandleId", "ownerWorkspaceId", "turnId"][v % 3];
    if (v < 3) delete m[f];
    else m[f] = 7;
    return back(n, opts(n, { muxMetadata: m }));
  },
  goal: (n) => ({
    ...back(n, opts(n), { goalKind: GOAL_CONTINUATION_KIND, goalId: `goal${n}` }),
    sealing: true,
  }),
  taskTurn: (n) => ({ ...back(n, opts(n), { taskTurnKind: "required_report" }), sealing: true }),
  preTurn: (n) => ({ ...back(n, opts(n), { preTurnMessages: [`pre${n}`] }), sealing: true }),
  emptyPreTurn: (n) => back(n, opts(n), { preTurnMessages: [] }),
  skipCompaction: (n) => ({ ...back(n, opts(n), { skipOnSendCompaction: true }), sealing: true }),
  skipHooks: (n) => ({ ...back(n, opts(n), { skipPromptHooks: true }), sealing: true }),
  backendState: (n) => ({ ...back(n, opts(n)), hooks: ["cancelState"] }),
  // Withdrawable sends: a staleness probe, a task-attempt token, a Stop fence (compactionAdmissionStale, which does not seal).
  userProbe: (n) => ({ ...user(n, normal(n)), hooks: ["admissionStale"], sealing: true }),
  taskAttempt: (n) => ({ ...user(n, normal(n)), hooks: ["turnAdmission"], sealing: true }),
  backendTask: (n) => ({ ...back(n, opts(n)), hooks: ["turnAdmission"], sealing: true }),
  fenced: (n) => ({ ...user(n, normal(n)), hooks: ["compactionStale"] }),
  fencedHidden: (n) => ({ ...back(n, opts(n)), hooks: ["compactionStale"] }),
};

export const buildSend = (kind: string, n: number, v = 0): Send => ({
  n,
  kind,
  ...KINDS[kind](n, v),
});

/** A user send that re-uses ids of earlier sends (a held re-send): `ids` as given. */
export const resend = (n: number, ids: Id[], sealedFlag: boolean): Send => ({
  ...buildSend(sealedFlag ? "sealedFlag" : "plain", n),
  kind: sealedFlag ? "resendSealed" : "resend",
  internal: {
    ...MANUAL(n),
    ...(sealedFlag ? { sealed: true } : {}),
    sendIdentities: json(ids),
  },
});

/** The real add() arguments, with every hook a function/object tagged with its send's token. */
export interface Token {
  stale: boolean;
  enqueued: number;
  disposed: string[];
}
export interface Handles {
  probes: Map<number, { stale: boolean }>;
  signals: Map<number, AbortController>;
  tokens: Map<number, Token>;
}
export function materialize(send: Send, tags: Map<unknown, string>, handles: Handles) {
  const { probes } = handles;
  const tok = tokenOf(send.n);
  const internal: Record<string, unknown> | undefined =
    send.internal === undefined && send.hooks.length === 0
      ? undefined
      : { ...(send.internal ?? {}) };
  const tag = <T>(x: T, name: string): T => (tags.set(x, `${name}${tok}`), x);
  for (const h of send.hooks) {
    if (h === "cancelSignal") {
      const c = new AbortController();
      handles.signals.set(send.n, c);
      internal![h] = tag(c.signal, "signal");
    } else if (h === "turnAdmission") {
      const t: Token = { stale: false, enqueued: 0, disposed: [] };
      handles.tokens.set(send.n, t);
      internal![h] = tag(
        {
          admissionStale: () => t.stale,
          onEnqueued: () => {
            t.enqueued += 1;
          },
          onAdmitted: () => undefined,
          onDisposed: (kind: string) => {
            t.disposed.push(kind);
          },
        },
        "token"
      );
    } else if (h === "compactionStale") {
      const p = probes.get(-send.n - 1) ?? { stale: false };
      probes.set(-send.n - 1, p);
      internal!.compactionAdmissionStale = () => p.stale;
    } else if (h === "cancelState")
      internal![h] = tag({ canceledBeforeAcceptance: false }, "state");
    else if (h === "admissionStale") {
      const p = { stale: false };
      probes.set(send.n, p);
      internal![h] = tag(() => p.stale, "probe");
    } else internal![h] = tag(() => undefined, h);
  }
  if (internal?.preTurnMessages)
    internal.preTurnMessages = (internal.preTurnMessages as string[]).map((id) =>
      tag({ id, role: "assistant", parts: [] }, `row:${id}`)
    );
  if (internal?.sendIdentities)
    internal.sendIdentities = (internal.sendIdentities as Id[]).map((x) => ({ ...x }));
  const options = send.options === undefined ? undefined : structuredClone(send.options);
  return { message: send.message, options, internal };
}

export const tokensIn = (text: string): number[] =>
  [...text.matchAll(/<t(\d+)>/g)].map((m) => Number(m[1]));
export const fileTokensIn = (files: unknown): number[] =>
  Array.isArray(files)
    ? files.flatMap((f) => {
        const m = /^f(\d+)\.png$/.exec((f as { filename?: string }).filename ?? "");
        return m ? [Number(m[1])] : [];
      })
    : [];

export const json = (x: unknown): Json =>
  x === undefined ? null : (JSON.parse(JSON.stringify(x)) as Json);

/** A function, signal or object handed to the queue, as the tag the test gave it. */
export function normInternal(
  internal: Record<string, unknown> | undefined,
  tags: Map<unknown, string>
): Json {
  if (internal === undefined) return null;
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(internal)) {
    if (v === undefined) continue;
    if (k === "preTurnMessages")
      out[k] = (v as unknown[]).map((row) => tags.get(row) ?? "untagged");
    else if (
      typeof v === "function" ||
      k === "cancelSignal" ||
      k === "cancelState" ||
      k === "turnAdmission"
    )
      out[k] =
        tags.get(v) ??
        (typeof v === "function" ? `fn:${String((v as () => unknown)())}` : "untagged");
    else out[k] = json(v);
  }
  return out;
}

const reviewsOf = (meta: unknown): Json[] => {
  const r = (meta as { reviews?: unknown } | null | undefined)?.reviews;
  return Array.isArray(r) ? (r as Json[]) : [];
};

/** Law a-batch-carries-every-send (and the class docblock "texts joined, file parts accumulated, first muxMetadata preserved, latest options win"). */
export function expectedOptions(members: Send[]): Json {
  const withOptions = members.filter((s) => s.options !== undefined);
  if (withOptions.length === 0) return null;
  const latest = withOptions[withOptions.length - 1].options!;
  const { fileParts: _f, authoredText: _a, queueDispatchMode: _q, ...rest } = latest;
  const holder = withOptions.findIndex((s) => s.options!.muxMetadata !== undefined);
  let meta: Json | undefined = holder === -1 ? undefined : withOptions[holder].options!.muxMetadata;
  const later =
    holder === -1
      ? []
      : withOptions.slice(holder + 1).flatMap((s) => reviewsOf(s.options!.muxMetadata));
  if (later.length > 0 && typeof meta === "object" && meta !== null && !Array.isArray(meta))
    meta = { ...meta, reviews: [...reviewsOf(meta), ...later] };
  // "Explicit pause is sticky within an entry (a batched steer must not unpause)"; else the latest policy wins.
  const policies = members
    .map((s) => s.options?.goalInterventionPolicy)
    .filter((p) => p !== undefined);
  const policy = policies.includes("pause") ? "pause" : policies[policies.length - 1];
  const files = members.flatMap((s) => (s.options?.fileParts as Json[] | undefined) ?? []);
  return json({
    ...rest,
    goalInterventionPolicy: policy,
    muxMetadata: meta,
    fileParts: files.length > 0 ? files : undefined,
  });
}

export interface Shape {
  stripped?: boolean;
}

/**
 * Law turn-bound-sends-own-their-turn: a turn-bound send's callbacks, provenance and correlation reach its
 * dispatch; a dispatch carries a flag (synthetic, agent-initiated, automatic acceptance) only when every
 * send in it has it (oracle header: the driver "passes no internal options for a send that has none").
 * Law a-batch-carries-every-send: "The dispatch launches its turn exactly when every send in it
 * launches" (maintainer decision 2026-12-16, PR #8763).
 */
export function expectedInternal(
  members: Send[],
  stripped: (s: Send) => boolean,
  stale: (s: Send) => boolean = () => false
): Json {
  const out: Record<string, Json> = {};
  const ids = members.flatMap((s) => (s.internal?.sendIdentities as Json[] | undefined) ?? []);
  if (ids.length > 0) out.sendIdentities = ids;
  if (members.every((s) => s.internal?.acceptanceOrigin === "automatic"))
    out.acceptanceOrigin = "automatic";
  if (members.every((s) => s.internal?.synthetic === true)) out.synthetic = true;
  if (members.every((s) => s.internal?.agentInitiated === true)) out.agentInitiated = true;
  if (members.every((s) => s.internal?.launchesTurn === true)) out.launchesTurn = true;
  for (const s of members) {
    const tok = tokenOf(s.n);
    const i = s.internal ?? {};
    if (i.goalKind != null) {
      out.goalKind = i.goalKind;
      out.goalId = i.goalId ?? null;
    }
    if (i.taskTurnKind != null) out.taskTurnKind = i.taskTurnKind;
    if (i.skipOnSendCompaction === true) out.skipOnSendCompaction = true;
    if (i.skipPromptHooks === true) out.skipPromptHooks = true;
    if (Array.isArray(i.preTurnMessages) && i.preTurnMessages.length > 0)
      out.preTurnMessages = (i.preTurnMessages as string[]).map((id) => `row:${id}${tok}`);
    for (const h of s.hooks) {
      if ((h === "onCanceled" || h === "onAcceptedPreStreamFailure") && stripped(s)) continue;
      if (h === "compactionStale") continue;
      out[h] =
        h === "cancelSignal"
          ? `signal${tok}`
          : h === "cancelState"
            ? `state${tok}`
            : h === "admissionStale"
              ? `probe${tok}`
              : h === "turnAdmission"
                ? `token${tok}`
                : `${h}${tok}`;
    }
  }
  // dequeueNext: "Stop fences every add without sealing ordinary follow-ups: the dispatched send is stale when any add's
  // probe reads stale" -- with a fence in the batch, the dispatched probe is a new one over every add's probe.
  if (members.some((s) => s.hooks.includes("compactionStale")))
    out.admissionStale = `fn:${members.some((s) => (s.hooks.includes("compactionStale") || s.hooks.includes("admissionStale")) && stale(s))}`;
  if (out.goalId === null) delete out.goalId;
  return Object.keys(out).length > 0 ? json(out) : null;
}

/** Texts joined by a line break (class docblock "texts joined"); a blank-padded text queues trimmed. */
export const expectedMessage = (members: Send[]) =>
  members
    .map((s) => s.message.trim())
    .filter((t) => t.length > 0)
    .join("\n");

/** Canonical JSON with sorted keys, for equality that ignores key order. */
export const canon = (x: unknown): string =>
  JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  );

/** A queue with deterministic entry ids and clock (MessageQueueDeps), so every run of a property is the same. */
export function newQueue(): MessageQueue {
  let next = 0;
  return new MessageQueue({ newEntryId: () => `entry-${++next}`, now: () => 5_000 });
}
