// Property test (tear pbt under bun test): every send kind between plain sends. For every kind of the send table
// (sends.ts), put between up to two plain sends of either author, the queue dispatches the entries the class
// docblock names ("plain messages batch into the newest open entry"; a send of the seal list starts and seals its
// own; user and backend sends never share one), each carrying its sends' joined texts, files, first metadata with
// later reviews, latest options and internal flags (laws a-batch-carries-every-send, turn-bound-sends-own-their-turn).
// Every kind once between plain sends of each author and each boundary (pinned examples run first), then the random mix.
// Property test (tear pbt under bun test), law a-send-id-queues-once: for every queue of user sends with send ids,
// an add whose ids are all queued under the same digests returns false and changes nothing; any other add that
// shares an id with a queued send is queued and dispatches alone.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  KINDS,
  buildSend,
  canon,
  expectedInternal,
  expectedMessage,
  expectedOptions,
  fileTokensIn,
  json,
  materialize,
  newQueue,
  normInternal,
  resend,
  tokensIn,
  type Handles,
  type Id,
  type Send,
} from "./messageQueue.tear.testUtils";

const NAMES = Object.keys(KINDS);
const NEIGHBOURS = ["none", "plain", "hidden", "turnEnd", "hiddenTurnEnd"] as const;
const neighbour = gen.constantFrom(...NEIGHBOURS);

const sealProperty = property(
  gen.constantFrom(...NAMES),
  gen.int(0, 5),
  neighbour,
  neighbour,
  (kind, v, before, after, cx) => {
    const q = newQueue();
    const tags = new Map<unknown, string>();
    const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
    const sends = [
      before === "none" ? undefined : buildSend(before, 0),
      buildSend(kind, 2, v),
      after === "none" ? undefined : buildSend(after, 3),
    ].filter((s): s is Send => s !== undefined);
    const entries: Send[][] = [];
    for (const s of sends) {
      const { message, options, internal } = materialize(s, tags, h);
      const ok = s.once
        ? q.addOnce(message, options as never, s.key, internal as never)
        : q.add(message, options as never, internal as never);
      const fileParts = s.options?.fileParts;
      const hasFiles = Array.isArray(fileParts) && fileParts.length > 0;
      // addInternal: "Reject if both text and file parts are empty".
      expect(ok, "add-accepts-iff-text-or-file").toBe(s.message.trim().length > 0 || hasFiles);
      if (!ok) continue;
      const tail = entries[entries.length - 1];
      const promoted = s.internal?.promoteAheadOfHiddenTurnEnd === true;
      if (tail && !tail[0].sealing && !s.sealing && tail[0].author === s.author) tail.push(s);
      else if (
        promoted &&
        tail?.[0].author === "backend" &&
        tail[0].options?.queueDispatchMode === "turn-end" &&
        s.options?.queueDispatchMode !== "turn-end"
      )
        entries.splice(entries.length - 1, 0, [s]);
      else entries.push([s]);
    }
    cx.collect(entries.length === sends.length ? "all-separate" : "batched");
    const ids = new Set<string>();
    for (const e of entries) {
      // Law an-entry-keeps-its-identity: the id the head showed just before the dispatch; no two dispatches share one.
      const headId = q.getNextQueueCutCandidate()?.entryId;
      // Law a-batch-carries-every-send: "tool-end if any send asked for it".
      const mode = q.getNextQueueCutCandidate()?.dispatchMode;
      if (
        !e.some(
          (x) =>
            x.hooks.includes("admissionStale") ||
            x.hooks.includes("cancelSignal") ||
            x.hooks.includes("turnAdmission")
        )
      )
        expect(mode, "boundary-tool-end-if-any").toBe(
          e.some((x) => x.options?.queueDispatchMode !== "turn-end") ? "tool-end" : "turn-end"
        );
      const d = q.dequeueNext();
      expect(typeof d.entryId, "dispatch-has-entry-id").toBe("string");
      expect(ids.has(d.entryId!), "dispatch-ids-distinct").toBe(false);
      ids.add(d.entryId!);
      if (headId !== undefined) expect(d.entryId, "dispatch-id-is-head-id").toBe(headId);
      const got = [
        ...new Set([...tokensIn(d.message), ...fileTokensIn(d.options?.fileParts)]),
      ].sort((a, b) => a - b);
      expect(got, "dispatch-holds-its-entry").toEqual(e.map((s) => s.n));
      expect(d.message, "dispatch-message-joins-texts").toBe(expectedMessage(e));
      expect(canon(json(d.options)), "dispatch-options").toBe(canon(expectedOptions(e)));
      expect(
        canon(normInternal(d.internal as Record<string, unknown> | undefined, tags)),
        "dispatch-internal-flags"
      ).toBe(canon(expectedInternal(e, () => false)));
    }
    expect(q.isEmpty(), "drained-empty").toBe(true);
    // Law no-throw: "dequeueNext on an empty queue returns { message: "" }".
    expect(q.dequeueNext(), "empty-dequeue-returns-empty-message").toStrictEqual({ message: "" });
  }
).cover("batched", 10);

// Every kind once between plain sends of each author and each boundary (pinned examples run first), then the random mix.
const pinned = NAMES.flatMap((kind) =>
  (["plain", "hidden", "turnEnd", "hiddenTurnEnd"] as const).map((n) => [kind, 1, n, n] as const)
);
propTest(
  "every send kind batches or seals as the docblock says, and its dispatch carries what it sent",
  { maxRuns: 400, seed: 1 },
  pinned.reduce((p, ex) => p.example(ex as never), sealProperty)
);

propTest(
  "a re-send of queued ids queues once, and a partial overlap dispatches alone",
  { maxRuns: 200, seed: 1 },
  property(
    gen.array(gen.constantFrom("plain", "ids", "ids", "file"), { minLength: 1, maxLength: 5 }),
    gen.int(0, 9),
    gen.constantFrom("same", "partial", "other-digest"),
    gen.bool(),
    (kinds, pick, how, sealedFlag, cx) => {
      const q = newQueue();
      const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
      const sends = kinds.map((k, i) => buildSend(k, i));
      for (const s of sends) {
        const { message, options, internal } = materialize(s, new Map(), h);
        expect(q.add(message, options as never, internal as never), "add-accepted").toBe(true);
      }
      const ids = sends.flatMap(
        (s) => (s.internal?.sendIdentities as unknown as Id[] | undefined) ?? []
      );
      cx.assume(ids.length > 0);
      const one = ids[pick % ids.length];
      const n = sends.length;
      const reIds =
        how === "same"
          ? [{ id: one.id, digest: one.digest }]
          : how === "partial"
            ? [
                { id: one.id, digest: one.digest },
                { id: `s${n}`, digest: `d${n}` },
              ]
            : [{ id: one.id, digest: "other" }];
      cx.collect(how);
      const before = q.getMessages();
      const r = resend(n, reIds, sealedFlag);
      const { message, options, internal } = materialize(r, new Map(), h);
      const added = q.add(message, options as never, internal as never);
      expect(added, "queued-ids-queue-once").toBe(how !== "same");
      if (!added) {
        expect(q.getMessages(), "refused-add-changes-nothing").toEqual(before);
        return;
      }
      const dispatched: number[][] = [];
      // Bounded: a queue that never empties (a broken dequeue) must fail, not grow without end.
      for (let i = 0; i < 64 && !q.isEmpty(); i++)
        dispatched.push(tokensIn(q.dequeueNext().message));
      expect(q.isEmpty(), "drained-empty").toBe(true);
      expect(
        dispatched.find((d) => d.includes(n)),
        "overlapping-ids-dispatch-alone"
      ).toEqual([n]);
    }
  )
);
