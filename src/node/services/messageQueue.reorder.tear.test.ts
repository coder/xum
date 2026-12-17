// Property test (tear pbt under bun test): one stated reorder (Send now, or the queued card's boundary toggle) of a
// generated queue. prioritizeNextUserEntry: "Move the oldest user-authored entry to the head"; setVisibleQueueDispatchMode:
// "Update the dispatch boundary for every user-visible queued entry" and "Keep those entries together at the FIFO
// head"; revalidateWorkspaceTurnCorrelations: a continuation that now follows an unrelated live entry is stripped
// (law turn-bound-sends-own-their-turn). Entries are known without a model: plain sends batch with the previous
// send of their author (class docblock); the others are sealed. A toggle that moves nothing may or may not re-check
// correlations (not stated), so then either outcome passes.
// Property test (tear pbt under bun test): one promoted add behind a generated queue. For every queue of user
// sends, hidden tool-end sends, hidden turn-end peer messages (some withdrawn) and workspace-turn sends, the promoted
// tool-end send lands where promotedToolEndInsertIndex's docblock says, and a continuation the move puts behind an
// unrelated live entry loses its correlation (revalidateWorkspaceTurnCorrelations' docblock). Entries are known
// here without a model of the queue: the generated sends are sealed except plain sends, which batch with the
// previous send of their author (class docblock "batch into the newest open entry").
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  PEER_TRIGGER,
  buildSend,
  materialize,
  newQueue,
  tokenOf,
  tokensIn,
  type Handles,
  type Mode,
  type Send,
} from "./messageQueue.tear.testUtils";

const REORDER_KINDS = [
  "plain",
  "turnEnd",
  "hidden",
  "hiddenTurnEnd",
  "wsTurn",
  "wsCont",
  "wsCont",
  "wsBare",
  "peerMsg",
  "probe",
] as const;
const reorderSendGen = gen.record({
  kind: gen.constantFrom(...REORDER_KINDS),
  v: gen.int(0, 5),
  withdraw: gen.bool(),
});
interface ReorderEntry {
  sends: Send[];
  user: boolean;
  sealed: boolean;
  live: boolean;
}

propTest(
  "a stated reorder moves user entries ahead and strips only continuations behind an unrelated entry",
  { maxRuns: 600, seed: 1 },
  property(
    gen.array(reorderSendGen, { minLength: 1, maxLength: 7 }),
    gen.array(gen.constantFrom("sendNow", "turn-end", "tool-end"), { minLength: 1, maxLength: 2 }),
    (list, ops, cx) => {
      const q = newQueue();
      const tags = new Map<unknown, string>();
      const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
      let entries: ReorderEntry[] = [];
      list.forEach((x, i) => {
        const s = buildSend(x.kind, i, x.v);
        const { message, options, internal } = materialize(s, tags, h);
        expect(
          s.once
            ? q.addOnce(message, options as never, s.key, internal as never)
            : q.add(message, options as never, internal as never),
          "add-accepted"
        ).toBe(true);
        const withdrawn = x.withdraw && s.hooks.includes("admissionStale");
        if (withdrawn) h.probes.get(i)!.stale = true;
        const tail = entries[entries.length - 1];
        if (tail && !tail.sealed && !s.sealing && tail.user === (s.author === "user"))
          tail.sends.push(s);
        else
          entries.push({
            sends: [s],
            user: s.author === "user",
            sealed: s.sealing,
            live: !withdrawn,
          });
      });
      // Each reorder in turn; a stripped continuation carries no correlation afterwards. `unsure` marks a
      // continuation whose strip depends on an unstated case (a toggle that moved nothing).
      const stripped = new Set<number>();
      const unsure = new Set<number>();
      let lastToggle: Mode | undefined;
      for (const op of ops) {
        const before = entries.map((e) => e.sends[0].n).join();
        let ok: boolean;
        if (op === "sendNow") {
          ok = q.prioritizeNextUserEntry();
          const k = entries.findIndex((e) => e.user);
          if (k > 0) entries = [entries[k], ...entries.slice(0, k), ...entries.slice(k + 1)];
        } else {
          ok = q.setVisibleQueueDispatchMode(op);
          if (entries.some((e) => e.user)) lastToggle = op;
          entries = [...entries.filter((e) => e.user), ...entries.filter((e) => !e.user)];
        }
        expect(ok, "reorder-iff-visible-entry").toBe(entries.some((e) => e.user));
        const moved = entries.map((e) => e.sends[0].n).join() !== before;
        cx.collect(moved ? "moved" : "unmoved");
        expect(q.getMessages().flatMap(tokensIn), "reorder-order").toEqual(
          entries.flatMap((e) => e.sends.map((s) => s.n))
        );
        if (!moved && op === "sendNow") continue;
        let unrelated = false;
        let prior: Send["corr"];
        for (const e of entries) {
          if (!e.live) continue;
          const n = e.sends[0].n;
          const c = stripped.has(n) || unsure.has(n) ? undefined : e.sends[0].corr;
          const same =
            c &&
            prior &&
            c.taskHandleId === prior.taskHandleId &&
            c.ownerWorkspaceId === prior.ownerWorkspaceId &&
            c.turnId === prior.turnId;
          if (c && !unrelated && (!prior || same)) {
            prior ??= c;
            continue;
          }
          unrelated = true;
          if (c && e.sends[0].internal?.workspaceTurnContinuation === true)
            (moved ? stripped : unsure).add(n);
        }
      }
      if (stripped.size > 0) cx.collect("stripped");
      const op = lastToggle;
      for (const e of entries) {
        const mode = q.getNextQueueCutCandidate()?.dispatchMode;
        const d = q.dequeueNext();
        expect(tokensIn(d.message), "drain-order").toEqual(e.sends.map((s) => s.n));
        // The toggle sets the boundary of every visible entry; hidden entries keep their own.
        if (op !== undefined && e.user && e.live)
          expect(mode, "card-sets-visible-boundary").toBe(op);
        const s = e.sends[0];
        if (s.corr === undefined || s.internal?.workspaceTurnContinuation !== true) continue;
        const meta = (d.options as { muxMetadata?: unknown } | undefined)?.muxMetadata;
        const keptMeta = s.options!.muxMetadata;
        const strippedMeta = s.peer ? { type: "agent-peer-message", ...PEER_TRIGGER } : undefined;
        if (unsure.has(s.n)) {
          expect(
            [JSON.stringify(keptMeta), JSON.stringify(strippedMeta)],
            "unstated-toggle-either-outcome"
          ).toContain(JSON.stringify(meta));
          continue;
        }
        const kept = !stripped.has(s.n);
        expect(meta, "continuation-metadata-kept-or-stripped").toEqual(
          kept ? keptMeta : strippedMeta
        );
        expect(tags.get(d.internal?.onCanceled), "continuation-callbacks-kept-or-dropped").toBe(
          kept ? `onCanceled${tokenOf(s.n)}` : undefined
        );
      }
      expect(q.isEmpty(), "drained-empty").toBe(true);
    }
  )
    .cover("moved", 20)
    .cover("stripped", 3)
);

const PRED = [
  "plain",
  "turnEnd",
  "hidden",
  "peerMsg",
  "peerMsg",
  "peerMsg",
  "wsTurn",
  "wsCont",
  "wsCont",
  "probe",
  "signal",
] as const;
const predGen = gen.record({
  kind: gen.constantFrom(...PRED),
  v: gen.int(0, 5),
  withdraw: gen.bool(),
});
const promGen = gen.record({ kind: gen.constantFrom("wsPromoted", "promoted"), v: gen.int(0, 5) });

interface PromoteEntry {
  sends: Send[];
  user: boolean;
  sealed: boolean;
  turnEnd: boolean;
  live: boolean;
}

propTest(
  "a promoted tool-end send lands before the first live hidden turn-end entry after the last user entry",
  { maxRuns: 1000, seed: 1 },
  property(gen.array(predGen, { minLength: 0, maxLength: 7 }), promGen, (preds, prom, cx) => {
    const q = newQueue();
    const tags = new Map<unknown, string>();
    const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
    const entries: PromoteEntry[] = [];
    preds.forEach((p, i) => {
      const s = buildSend(p.kind, i, p.v);
      const { message, options, internal } = materialize(s, tags, h);
      const ok = s.once
        ? q.addOnce(message, options as never, s.key, internal as never)
        : q.add(message, options as never, internal as never);
      expect(ok, "predecessor-add-accepted").toBe(true);
      // A withdrawn entry: its admission probe reads stale, or its cancel signal fired.
      const withdrawn =
        p.withdraw && (s.hooks.includes("admissionStale") || s.hooks.includes("cancelSignal"));
      if (withdrawn) {
        const probe = h.probes.get(i);
        if (probe) probe.stale = true;
        h.signals.get(i)?.abort("withdrawn");
      }
      const tail = entries[entries.length - 1];
      const user = s.author === "user";
      const turnEnd = s.options?.queueDispatchMode === "turn-end";
      if (tail && !tail.sealed && !s.sealing && tail.user === user) {
        tail.sends.push(s);
        if (!turnEnd) tail.turnEnd = false;
      } else entries.push({ sends: [s], user, sealed: s.sealing, turnEnd, live: !withdrawn });
    });
    const p = buildSend(prom.kind, preds.length, prom.v);
    const { message, options, internal } = materialize(p, tags, h);
    expect(q.add(message, options as never, internal as never), "promoted-add-accepted").toBe(true);
    // promotedToolEndInsertIndex: "before the first live hidden turn-end entry after the last user-authored entry, else at the end".
    const tail = entries[entries.length - 1];
    let at = entries.length;
    if (!(tail && !tail.sealed && !p.sealing && !tail.user)) {
      let floor = entries.length;
      while (floor > 0 && !entries[floor - 1].user) floor -= 1;
      const blocking = entries.findIndex((e, i) => i >= floor && e.turnEnd && e.live);
      if (blocking !== -1) at = blocking;
    }
    const joined = at === entries.length && tail && !tail.sealed && !p.sealing && !tail.user;
    if (joined) tail.sends.push(p);
    else
      entries.splice(at, 0, {
        sends: [p],
        user: false,
        sealed: p.sealing,
        turnEnd: false,
        live: true,
      });
    const moved = at !== entries.length - 1 && !joined;
    cx.collect(moved ? "moved" : joined ? "joined-tail" : "last");
    const expectedOrder = entries.flatMap((e) => e.sends.map((s) => s.n));
    expect(q.getMessages().flatMap(tokensIn), "promotion-placement").toEqual(expectedOrder);
    // revalidateWorkspaceTurnCorrelations, run when the promotion moved the entry: a continuation behind an unrelated
    // live entry (no correlation, or another one than the first) is stripped; withdrawn entries are skipped.
    const stripped = new Set<number>();
    if (moved) {
      let unrelated = false;
      let prior: Send["corr"];
      for (const e of entries) {
        if (!e.live) continue;
        const s = e.sends[0];
        const c = s.corr;
        const same =
          c &&
          prior &&
          c.taskHandleId === prior.taskHandleId &&
          c.ownerWorkspaceId === prior.ownerWorkspaceId &&
          c.turnId === prior.turnId;
        if (c && !unrelated && (!prior || same)) {
          prior ??= c;
          continue;
        }
        unrelated = true;
        if (c && s.internal?.workspaceTurnContinuation === true) stripped.add(s.n);
      }
    }
    if (stripped.size > 0) cx.collect("stripped");
    // Every dispatch comes out in that order; a stripped continuation keeps only its peer attribution and loses its
    // correlation callbacks (law turn-bound-sends-own-their-turn).
    for (const e of entries) {
      const d = q.dequeueNext();
      expect(tokensIn(d.message), "drain-order").toEqual(e.sends.map((s) => s.n));
      const s = e.sends[0];
      if (s.corr === undefined) continue;
      const meta = (d.options as { muxMetadata?: unknown } | undefined)?.muxMetadata;
      const kept = !stripped.has(s.n);
      expect(meta, "continuation-metadata-kept-or-stripped").toEqual(
        kept
          ? s.options!.muxMetadata
          : s.peer
            ? { type: "agent-peer-message", fromWorkspaceId: "peer-ws", relationship: "sibling" }
            : undefined
      );
      expect(tags.get(d.internal?.onCanceled), "continuation-callbacks-kept-or-dropped").toBe(
        kept ? `onCanceled${tokenOf(s.n)}` : undefined
      );
    }
    expect(q.isEmpty(), "drained-empty").toBe(true);
  })
    .cover("moved", 10)
    .cover("stripped", 3)
);
