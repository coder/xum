// Property test (tear pbt under bun test) of the two durable-boundary predicates every history
// read starts from, ported from the historyLoad oracle's rows law ("the latest durable boundary
// (an assistant row with compactionBoundary: true, compacted of true, user, idle or heartbeat and
// a positive integer epoch, or an assistant row with contextBoundaryKind: \"reset\")").
// Authority: compactionBoundary.ts isDurableCompactionBoundaryMarker ("malformed persisted
// boundary metadata should be ignored, not crash request assembly") and
// isDurableContextResetBoundaryMarker; historyService.test.ts "does not treat malformed
// compactionBoundary rows as structural boundaries".
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { MuxMessage } from "@/common/types/message";
import {
  isDurableCompactionBoundaryMarker,
  isDurableContextResetBoundaryMarker,
} from "./compactionBoundary";

const ROLES = ["assistant", "user", "system"] as const;
// Each value with whether the rule counts it.
const BOUNDARY_FLAGS = [
  { value: true, ok: true },
  { value: "true", ok: false },
  { value: 1, ok: false },
  { value: undefined, ok: false },
] as const;
const COMPACTED = [
  { value: true, ok: true },
  { value: "user", ok: true },
  { value: "idle", ok: true },
  { value: "heartbeat", ok: true },
  { value: false, ok: false },
  { value: "bogus", ok: false },
  { value: undefined, ok: false },
] as const;
const EPOCHS = [
  { value: 1, ok: true },
  { value: 7, ok: true },
  { value: 0, ok: false },
  { value: -1, ok: false },
  { value: 1.5, ok: false },
  { value: "1", ok: false },
  { value: Infinity, ok: false },
  { value: Number.NaN, ok: false },
  { value: undefined, ok: false },
] as const;
const KINDS = [
  { value: "reset", ok: true },
  { value: "compaction", ok: false },
  { value: "Reset", ok: false },
  { value: undefined, ok: false },
] as const;

const pick = <T>(list: readonly T[]) =>
  gen.int({ min: 0, max: list.length - 1 }).map((i) => list[i]);

/** A row as a read parses it: the role and metadata are whatever the line held. */
function message(role: string, metadata: Record<string, unknown> | undefined): MuxMessage {
  const defined = metadata
    ? Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined))
    : undefined;
  const row: Record<string, unknown> = { id: "m", role, parts: [] };
  if (defined) row.metadata = defined;
  return row as unknown as MuxMessage;
}

propTest(
  "a compaction boundary is durable exactly when assistant, flagged, compacted and at a positive epoch",
  { seed: 1, maxRuns: 400 },
  property(
    pick(ROLES),
    pick(BOUNDARY_FLAGS),
    pick(COMPACTED),
    pick(EPOCHS),
    gen.bool(),
    (role, flag, compacted, epoch, noMetadata, cx) => {
      const row = message(
        role,
        noMetadata
          ? undefined
          : {
              compactionBoundary: flag.value,
              compacted: compacted.value,
              compactionEpoch: epoch.value,
            }
      );
      const owed = !noMetadata && role === "assistant" && flag.ok && compacted.ok && epoch.ok;
      cx.collect(owed ? "durable" : "not durable");
      expect(isDurableCompactionBoundaryMarker(row), "durable compaction boundary").toBe(owed);
    }
  ).example(["assistant", BOUNDARY_FLAGS[0], COMPACTED[3], EPOCHS[1], false])
);

propTest(
  "a reset boundary is durable exactly when an assistant row holds the reset kind",
  { seed: 1, maxRuns: 100 },
  property(pick(ROLES), pick(KINDS), gen.bool(), (role, kind, noMetadata) => {
    const row = message(role, noMetadata ? undefined : { contextBoundaryKind: kind.value });
    const owed = !noMetadata && role === "assistant" && kind.ok;
    expect(isDurableContextResetBoundaryMarker(row), "durable reset boundary").toBe(owed);
  }).example(["assistant", KINDS[0], false])
);

// The read paths call the compaction predicate with no message (an unreadable row).
propTest(
  "no message is no compaction boundary",
  { seed: 1, maxRuns: 1 },
  property(gen.constant(undefined), (none) => {
    expect(isDurableCompactionBoundaryMarker(none), "undefined is no boundary").toBe(false);
  })
);
