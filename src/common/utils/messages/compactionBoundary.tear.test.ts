// Exhaustive table test of the two durable-boundary predicates every history read starts from,
// ported from the historyLoad oracle's rows law ("the latest durable boundary
// (an assistant row with compactionBoundary: true, compacted of true, user, idle or heartbeat and
// a positive integer epoch, or an assistant row with contextBoundaryKind: \"reset\")").
// Authority: compactionBoundary.ts isDurableCompactionBoundaryMarker ("malformed persisted
// boundary metadata should be ignored, not crash request assembly") and
// isDurableContextResetBoundaryMarker; historyService.test.ts "does not treat malformed
// compactionBoundary rows as structural boundaries".
import { expect, test } from "bun:test";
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

/** A row as a read parses it: the role and metadata are whatever the line held. */
function message(role: string, metadata: Record<string, unknown> | undefined): MuxMessage {
  const defined = metadata
    ? Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined))
    : undefined;
  const row: Record<string, unknown> = { id: "m", role, parts: [] };
  if (defined) row.metadata = defined;
  return row as unknown as MuxMessage;
}

// Every combination, not a sample: 3 roles x 4 flags x 7 compacted values x 9 epochs, each with
// and without metadata, is 1512 rows, which take milliseconds.
test("a compaction boundary is durable exactly when assistant, flagged, compacted and at a positive epoch", () => {
  let cases = 0;
  for (const role of ROLES)
    for (const flag of BOUNDARY_FLAGS)
      for (const compacted of COMPACTED)
        for (const epoch of EPOCHS)
          for (const noMetadata of [false, true]) {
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
            expect(
              isDurableCompactionBoundaryMarker(row),
              `durable compaction boundary: ${JSON.stringify({ role, flag: String(flag.value), compacted: String(compacted.value), epoch: String(epoch.value), noMetadata })}`
            ).toBe(owed);
            cases++;
          }
  expect(cases, "every combination is checked").toBe(1512);
  // The read paths call the compaction predicate with no message (an unreadable row).
  expect(isDurableCompactionBoundaryMarker(undefined), "undefined is no boundary").toBe(false);
});

test("a reset boundary is durable exactly when an assistant row holds the reset kind", () => {
  for (const role of ROLES)
    for (const kind of KINDS)
      for (const noMetadata of [false, true]) {
        const row = message(role, noMetadata ? undefined : { contextBoundaryKind: kind.value });
        const owed = !noMetadata && role === "assistant" && kind.ok;
        expect(
          isDurableContextResetBoundaryMarker(row),
          `durable reset boundary: ${JSON.stringify({ role, kind: String(kind.value), noMetadata })}`
        ).toBe(owed);
      }
});
