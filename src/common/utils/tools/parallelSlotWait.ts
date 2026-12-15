import type { ParallelSlotWait } from "@/common/types/stream";

const ORDINAL_RULES = new Intl.PluralRules("en-US", { type: "ordinal" });
const ORDINAL_SUFFIXES: Record<Intl.LDMLPluralRule, string> = {
  zero: "th",
  one: "st",
  two: "nd",
  few: "rd",
  many: "th",
  other: "th",
};

/**
 * What a task call that waits for a parallel slot shows: on its card, and as the line its
 * `xum tool` process prints. The place is in this process's line only: another Xum process holds
 * its own waiting calls.
 */
export function formatParallelSlotWait(wait: ParallelSlotWait): string {
  const place = `${wait.place}${ORDINAL_SUFFIXES[ORDINAL_RULES.select(wait.place)]}`;
  return `waiting for a parallel slot (${place} in line in this Xum process; ${wait.running} of ${wait.maxParallel} running)`;
}
