// The sanitizer ends: it returns on the strings and tool outputs the rule properties draw (the same
// generators, seed and counts), on every pinned example, cycles included, and on 100,000-level trees.
// Authority: sanitizeUnknownForProviderOutput's doc ("The walk keeps its own stack, so a deep tree
// cannot overflow the call stack", "A container met again maps to its output, so ... a cycle
// ends"), and AGENTS.md (invalid persisted state never bricks a workspace or reaches a provider
// request); the retired oracle owed this as "no throw". A walk that never ends cannot be stopped on
// the thread that runs it, so the inputs run in a worker that the test stops past a deadline far
// above their normal time, or once the process has grown far past what they need.
import { expect, test } from "bun:test";
import { sample } from "@anomaly/tear/pbt";
import {
  CYCLE_EXAMPLES,
  SEED,
  STRING_EXAMPLES,
  TREE_EXAMPLES,
  stringGen,
  treeGen,
} from "./providerOutputSanitization.tear.testUtils";

/** Far above the inputs' time on a loaded machine. */
const DEADLINE_MS = 20_000;
/** Far above what the inputs need: a walk that keeps pushing frames passes it within a second. */
const GROWTH_LIMIT_MB = 1_024;
const POLL_MS = 20;

const strings = [
  ...sample(stringGen, { seed: SEED, count: 300 }).map(({ value }) => value),
  ...STRING_EXAMPLES,
].map((piece) => piece.raw);
const plans = [
  ...sample(treeGen(false), { seed: SEED, count: 200 }).map(({ value }) => value),
  ...TREE_EXAMPLES,
  ...sample(treeGen(true), { seed: SEED, count: 100 }).map(({ value }) => value),
  ...CYCLE_EXAMPLES,
];

test(
  "the sanitizer returns on the drawn outputs, the pinned examples, cycles and 100,000-level trees",
  async () => {
    const baseline = process.memoryUsage().rss;
    const worker = new Worker(
      new URL("./providerOutputSanitization.tear.worker.ts", import.meta.url)
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    try {
      const race = Promise.race([
        new Promise<string>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent<string>) => resolve(event.data);
          worker.onerror = (event) => reject(new Error(event.message));
        }),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("past the deadline"), DEADLINE_MS);
        }),
        new Promise<string>((resolve) => {
          poll = setInterval(() => {
            const grown = (process.memoryUsage().rss - baseline) / 2 ** 20;
            if (grown > GROWTH_LIMIT_MB) resolve(`grew ${Math.round(grown)} MB`);
          }, POLL_MS);
        }),
      ]);
      worker.postMessage({ strings, plans });
      const outcome = await race;
      expect(outcome, "the sanitizer returns").toBe("done");
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      worker.terminate();
    }
  },
  DEADLINE_MS + 10_000
);
