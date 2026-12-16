// Property test (tear pbt under bun test): Stop's restore reads for a generated queue of user sends. For every
// sequence of user sends, getInputsForRestore and getRestorableManualSends describe exactly the user's manual
// entries in queue order, each held send equals that entry's dispatch, and the restore gives back the typed text
// (or the typed command), the attachments and the review notes (law stop-gives-back-what-dispatch-would-send).
// Entries are known without a model: plain sends batch with the previous plain send (class docblock "batch into
// the newest open entry"); a send of the seal list starts its own.
// Property test (tear pbt under bun test), law removal-takes-only-its-own: one removal from a generated queue.
// removeByDedupeKeyPrefix: "A keyed add owns its entry, so each match removes exactly that send"; removeWorkspaceTurn:
// "Remove only the entry pinned to this workspace-turn handle, leaving unrelated queued messages intact ... null when
// no entry matches"; removeEntry: "Remove exactly the queued entry identified by a peekNext capture ... null when the
// head moved since the capture", its token "disposed as refused"; getClearCallbacks: "Cancellation callbacks for every
// pending entry, in queue order"; hasDedupeKey: "Keys release when their entry dispatches or the queue is cleared".
// Entries are known without a model: plain sends batch with the previous send of their author; the others are sealed.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  KEYS,
  buildSend,
  canon,
  expectedMessage,
  expectedOptions,
  json,
  materialize,
  newQueue,
  tokenOf,
  tokensIn,
  type Handles,
  type Json,
  type Send,
} from "./messageQueue.tear.testUtils";

const USER_KINDS = [
  "plain",
  "padded",
  "file",
  "fileOnly",
  "review",
  "reviewOnly",
  "reviewNoMeta",
  "noMeta",
  "bare",
  "pause",
  "steer",
  "turnEnd",
  "autoUser",
  "ids",
  "oneShot",
  "compact",
  "skill",
  "workflow",
  "answer",
  "mcp",
  "planReview",
  "acp",
  "sealedFlag",
] as const;
const userSendGen = gen.record({ kind: gen.constantFrom(...USER_KINDS), v: gen.int(0, 5) });
const reviewsOf = (s: Send): Json[] =>
  (s.options?.muxMetadata as { reviews?: Json[] } | undefined)?.reviews ?? [];

propTest(
  "Stop gives back every manual entry as the drain would send it",
  { maxRuns: 300, seed: 1 },
  property(gen.array(userSendGen, { minLength: 1, maxLength: 6 }), (list, cx) => {
    const q = newQueue();
    const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
    const entries: Send[][] = [];
    list.forEach((x, i) => {
      const s = buildSend(x.kind, i, x.v);
      const { message, options, internal } = materialize(s, new Map(), h);
      expect(q.add(message, options as never, internal as never), "add-accepted").toBe(true);
      const tail = entries[entries.length - 1];
      if (tail && !tail[0].sealing && !s.sealing) tail.push(s);
      else entries.push([s]);
    });
    const inputs = q.getInputsForRestore();
    const held = q.getRestorableManualSends();
    const input = q.getInputForRestore();
    const drained = entries.map(() => q.dequeueNext());
    expect(q.isEmpty(), "drained-empty").toBe(true);
    // getAcceptanceOrigin: an entry is the user's manual input unless every add in it was accepted automatically.
    const manual = entries
      .map((e, k) => ({ e, d: drained[k] }))
      .filter(({ e }) => e.some((s) => s.internal?.acceptanceOrigin !== "automatic"));
    cx.collect(entries.some((e) => e.length > 1) ? "batched" : "single");
    if (manual.some(({ e }) => e.some((s) => s.restoreFiles))) cx.collect("compact-follow-up");
    expect(inputs.length, "restore-entries-are-manual-entries").toBe(manual.length);
    const withOptions = manual.filter(({ d }) => d.options !== undefined);
    expect(held.length, "held-sends-are-manual-entries-with-options").toBe(withOptions.length);
    manual.forEach(({ e, d }, k) => {
      expect(d.message, "dispatch-message-joins-texts").toBe(expectedMessage(e));
      expect(canon(json(d.options)), "dispatch-options").toBe(canon(expectedOptions(e)));
      const text =
        (e.length === 1 ? e[0].command : undefined) ?? e.flatMap((s) => s.typed).join("\n");
      const files = [
        ...e.flatMap((s) => s.restoreFiles ?? []),
        ...e.flatMap((s) => (s.options?.fileParts as Json[] | undefined) ?? []),
      ];
      const reviews = [...e.flatMap((s) => s.restoreReviews ?? []), ...e.flatMap(reviewsOf)];
      const ids = e
        .flatMap((s) => (s.internal?.sendIdentities as Array<{ id: string }> | undefined) ?? [])
        .map((x) => x.id);
      expect(json(inputs[k]), "restore-entry-text-files-reviews-ids").toEqual(
        json({
          text,
          ...(files.length ? { fileParts: files } : {}),
          ...(reviews.length ? { reviews } : {}),
          sendIds: ids,
        })
      );
    });
    withOptions.forEach(({ e, d }, k) => {
      const { authoredText, ...options } = held[k].options as Record<string, unknown>;
      expect(held[k].message, "held-message-is-dispatch-message").toBe(d.message);
      expect(canon(json(options)), "held-options-are-dispatch-options").toBe(
        canon(json(d.options))
      );
      const authored = e
        .flatMap((s) =>
          s.message.trim()
            ? [
                (typeof s.options?.authoredText === "string"
                  ? s.options.authoredText
                  : s.message
                ).trim(),
              ]
            : []
        )
        .join("\n");
      expect(authoredText, "held-keeps-authored-text").toBe(
        authored !== d.message ? authored : undefined
      );
      // sendIdentitiesOf: a held copy "can be re-sent after a publication", so it drops `unpublished`.
      const ids = e
        .flatMap(
          (s) =>
            (s.internal?.sendIdentities as Array<{ id: string; digest: string }> | undefined) ?? []
        )
        .map(({ id, digest }) => ({ id, digest }));
      expect(json(held[k].sendIdentities), "held-ids-without-unpublished").toEqual(
        ids.length ? ids : null
      );
      expect(held[k].attachmentCount, "held-attachment-count").toBe(
        e.flatMap((s) => (s.options?.fileParts as Json[] | undefined) ?? []).length
      );
      expect(held[k].reviewCount, "held-review-count").toBe(
        [...e.flatMap((s) => s.restoreReviews ?? []), ...e.flatMap(reviewsOf)].length
      );
      expect(held[k].displayText, "held-display-text-is-restore-text").toBe(
        inputs[manual.findIndex((m) => m.d === d)].text
      );
    });
    // getInputsForRestore: "getInputForRestore per restorable entry".
    const texts = inputs
      .map((i) => i.text)
      .filter((t) => t.length > 0)
      .join("\n");
    expect(json(input), "restore-is-per-entry-restores-joined").toEqual(
      inputs.length === 0
        ? null
        : json({
            text: texts,
            fileParts: inputs.flatMap((i) => i.fileParts ?? []),
            reviews: inputs.some((i) => i.reviews)
              ? inputs.flatMap((i) => i.reviews ?? [])
              : undefined,
          })
    );
  })
    .cover("batched", 20)
    .cover("compact-follow-up", 3)
);

const REMOVAL_KINDS = [
  "plain",
  "hidden",
  "keyedHidden",
  "keyedHidden",
  "keyedUser",
  "wsTurn",
  "wsCont",
  "wsBare",
  "canceled",
  "preStream",
  "taskAttempt",
  "backendTask",
  "partialTurn",
] as const;
const REMOVAL_OPS = [
  "prefix:p0:",
  "prefix:p1:",
  "prefix:agent-msg:",
  "prefix:k",
  "prefix:",
  "turn:h0",
  "turn:h1",
  "turn:",
  "turn:zz",
  "head",
  "stale",
  "clear",
] as const;
const removalSendGen = gen.record({ kind: gen.constantFrom(...REMOVAL_KINDS), v: gen.int(0, 5) });

const callbacksOf = (e: Send[]) => {
  const out: Record<string, string> = {};
  for (const s of e)
    for (const h of ["onCanceled", "onAcceptedPreStreamFailure"] as const)
      if (s.hooks.includes(h)) out[h] = `${h}${tokenOf(s.n)}`;
  return out;
};

propTest(
  "a removal takes exactly its own entries and hands back their callbacks",
  { maxRuns: 500, seed: 1 },
  property(
    gen.array(removalSendGen, { minLength: 0, maxLength: 7 }),
    gen.constantFrom(...REMOVAL_OPS),
    (list, op, cx) => {
      const q = newQueue();
      const tags = new Map<unknown, string>();
      const h: Handles = { probes: new Map(), signals: new Map(), tokens: new Map() };
      let entries: Send[][] = [];
      list.forEach((x, i) => {
        const s = buildSend(x.kind, i, x.v);
        const { message, options, internal } = materialize(s, tags, h);
        const held = s.key !== undefined && entries.some((e) => e[0].key === s.key);
        // addOnce: "Returns true if the message was queued" -- false while its key is held.
        const ok = s.once
          ? q.addOnce(message, options as never, s.key, internal as never)
          : q.add(message, options as never, internal as never);
        expect(ok, "add-once-refuses-held-key").toBe(!held);
        if (!ok) return;
        const tail = entries[entries.length - 1];
        if (tail && !tail[0].sealing && !s.sealing && tail[0].author === s.author) tail.push(s);
        else entries.push([s]);
      });
      for (const k of KEYS)
        expect(q.hasDedupeKey(k), "key-held-iff-keyed-send-queued").toBe(
          entries.some((e) => e[0].key === k)
        );
      const cbs = (x: unknown): Json =>
        JSON.parse(
          JSON.stringify(x, (_k, v: unknown) => (typeof v === "function" ? tags.get(v) : v)) ??
            "null"
        ) as Json;
      let removed: Send[][] = [];
      let disposal = "canceled-before-admission";
      if (op.startsWith("prefix:")) {
        const p = op.slice("prefix:".length);
        removed = entries.filter((e) => p.length > 0 && e[0].key?.startsWith(p) === true);
        const r = q.removeByDedupeKeyPrefix(p);
        expect(r.removedCount, "prefix-removal-count").toBe(removed.length);
        expect(cbs(r.callbacks), "prefix-removal-callbacks").toEqual(
          removed.map(callbacksOf).filter((c) => Object.keys(c).length > 0)
        );
      } else if (op.startsWith("turn:")) {
        const hd = op.slice("turn:".length);
        const k = entries.findIndex((e) => hd.length > 0 && e[0].corr?.taskHandleId === hd);
        removed = k === -1 ? [] : [entries[k]];
        const r = q.removeWorkspaceTurn(hd);
        if (k === -1) expect(r, "turn-removal-null-without-match").toBeNull();
        else expect(cbs(r), "turn-removal-callbacks").toEqual(callbacksOf(entries[k]));
      } else if (op === "head") {
        removed = entries.slice(0, 1);
        const r = q.removeEntry(q.peekNext()?.identity);
        if (removed.length === 0) expect(r, "head-removal-null-on-empty").toBeNull();
        else expect(cbs(r), "head-removal-callbacks").toEqual(callbacksOf(removed[0]));
        disposal = "refused";
      } else if (op === "stale") {
        const head = q.peekNext();
        if (head) {
          q.dequeueNext();
          entries = entries.slice(1);
        }
        expect(q.removeEntry(head?.identity), "stale-capture-removes-nothing").toBeNull();
      } else {
        expect(cbs(q.getClearCallbacks()), "clear-callbacks").toEqual(
          entries.map(callbacksOf).filter((c) => Object.keys(c).length > 0)
        );
        removed = entries;
        q.clear();
      }
      cx.collect(removed.length > 1 ? "several" : removed.length === 1 ? "one" : "none");
      const gone = new Set(removed.flat().map((s) => s.n));
      entries = entries.filter((e) => !removed.includes(e));
      for (const k of KEYS)
        expect(q.hasDedupeKey(k), "key-released-by-removal").toBe(
          entries.some((e) => e[0].key === k)
        );
      for (const [n, t] of h.tokens)
        expect(t.disposed, "token-disposed-only-by-removal").toEqual(gone.has(n) ? [disposal] : []);
      for (const e of entries)
        expect(tokensIn(q.dequeueNext().message), "remaining-dispatch-order").toEqual(
          e.map((s) => s.n)
        );
      expect(q.isEmpty(), "drained-empty").toBe(true);
    }
  )
    .cover("one", 12)
    .cover("several", 2)
);
