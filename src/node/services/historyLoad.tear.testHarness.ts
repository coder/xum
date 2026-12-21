// The law runner of historyLoad.tear.test.ts: each law's generated and constructed histories run
// as tear properties (bun test), through the same resolve, model, driver and check the law names.
import { isDeepStrictEqual } from "node:util";
import { expect } from "bun:test";
import { gen, property, sample, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

/** One value a driver recorded, at its checkpoint. */
export interface Observation {
  checkpoint: string;
  value: unknown;
}
export type Verdict =
  | { kind: "pass" }
  | { kind: "violation"; checkpoint: string; law: string; message: string; detail?: unknown };
export const pass: Verdict = { kind: "pass" };
export const violation = (
  checkpoint: string,
  message: string,
  law: string,
  detail?: unknown
): Verdict => ({
  kind: "violation",
  checkpoint,
  law,
  message,
  ...(detail === undefined ? {} : { detail }),
});
/** A violation of `law` at `checkpoint` when `actual` is not the owed `expected`. */
export function differs(
  checkpoint: string,
  law: string,
  actual: unknown,
  expected: unknown,
  difference = "the observed value differs from the owed value"
): Verdict | undefined {
  if (isDeepStrictEqual(actual, expected)) return undefined;
  return violation(checkpoint, difference, law, { actual, expected });
}

/** The few generator shapes the laws' grammars use, over tear's generators. */
export const fc = {
  record: gen.record,
  constantFrom: <const T extends readonly unknown[]>(...values: T): Gen<T[number]> =>
    gen.constantFrom(...values),
  constant: <T>(value: T): Gen<T> => gen.constant(value),
  boolean: (): Gen<boolean> => gen.bool(),
  nat: (options: { max: number }): Gen<number> => gen.int({ min: 0, max: options.max }),
  integer: (options: { min: number; max: number }): Gen<number> => gen.int(options),
  array: <T>(item: Gen<T>, options: { minLength?: number; maxLength: number }): Gen<T[]> =>
    gen.array(item, { minLength: options.minLength ?? 0, maxLength: options.maxLength }),
  oneof: <T>(...branches: ReadonlyArray<{ arbitrary: Gen<T>; weight: number }>): Gen<T> =>
    gen.frequency(branches.map((branch) => [branch.weight, branch.arbitrary] as const)),
};
// eslint-disable-next-line @typescript-eslint/no-namespace
export declare namespace fc {
  type Arb<T> = Gen<T>;
}

interface Law<H, P, M> {
  id: string;
  owns: readonly string[];
  law: { statement: string; authority: string; limits: string };
  histories: {
    arbitrary: Gen<H>;
    runs: number;
    /** Each constructed history must reach every state it `enters` (`reached` names them). */
    constructed?: ReadonlyArray<{
      name: string;
      enters?: readonly string[];
      build: (generated: H) => H;
    }>;
    /**
     * States the generated histories must reach in every run, each by at least one history, so a
     * grammar or a call order that drifts away from them fails instead of judging nothing.
     */
    generatedReach?: readonly string[];
    /** The state of a history whose planned event (a fault, a reclaim) never happened. */
    missed?: string;
  };
  resolve?: (history: H) => P;
  model: (plan: P) => M;
  driver: (plan: P, observe: (checkpoint: string, value: unknown) => void) => Promise<void> | void;
  check: (plan: P, observations: readonly Observation[], model: M) => Verdict;
  /** The states a history reached, from its plan and what the driver recorded. */
  reached?: (plan: P, observations: readonly Observation[]) => readonly string[];
}

const SEED = 1;
/** A history drives real services on disk; a failing one shrinks only this far. */
const SHRINK = { maxShrinkTrials: 40, maxShrinkStalls: 10, slowCaseMs: null } as const;
const TIMEOUT_MS = 600_000;

/**
 * Registers `law` as two properties: its generated histories, and each constructed history over
 * a generated base (every constructed one a pinned example).
 */
export function historyLaw<H, P = H, M = unknown>(law: Law<H, P, M>): void {
  const run = async (history: H): Promise<readonly string[]> => {
    const plan = law.resolve ? law.resolve(history) : (history as unknown as P);
    const observations: Observation[] = [];
    await law.driver(plan, (checkpoint, value) => observations.push({ checkpoint, value }));
    expect(law.check(plan, observations, law.model(plan)), law.id).toEqual(pass);
    return law.reached?.(plan, observations) ?? [];
  };
  let generated = property(law.histories.arbitrary, async (history, cx) => {
    for (const state of await run(history)) cx.collect(state);
  });
  // cover(state, 0): the run fails unless some generated history reaches the state.
  for (const state of law.histories.generatedReach ?? []) generated = generated.cover(state, 0);
  propTest(
    `${law.id}: generated histories`,
    { seed: SEED, maxRuns: law.histories.runs, timeout: TIMEOUT_MS, ...SHRINK },
    generated
  );
  const constructed = law.histories.constructed ?? [];
  if (constructed.length === 0) return;
  if (!law.reached && constructed.some((entry) => (entry.enters ?? []).length > 0))
    throw new Error(`${law.id}: constructed histories enter states, but the law reaches none`);
  const bases = sample(law.histories.arbitrary, { seed: SEED, count: constructed.length });
  let built = property(
    gen.int({ min: 0, max: constructed.length - 1 }),
    law.histories.arbitrary,
    async (index, base) => {
      const { name, enters = [], build } = constructed[index];
      const reached = await run(build(base));
      // A constructed history plans its event at a call number found on today's code: if the
      // code's calls shift, the event misses, and the history must fail instead of judging nothing.
      const { missed } = law.histories;
      if (missed !== undefined)
        expect(reached.includes(missed), `${law.id}: "${name}" reaches its planned event`).toBe(
          false
        );
      expect(
        enters.filter((state) => !reached.includes(state)),
        `${law.id}: "${name}" reaches every state it enters`
      ).toEqual([]);
    }
  );
  for (const [index, base] of bases.entries()) built = built.example([index, base.value]);
  propTest(
    `${law.id}: constructed histories`,
    { seed: SEED, maxRuns: constructed.length, timeout: TIMEOUT_MS, ...SHRINK },
    built
  );
}
