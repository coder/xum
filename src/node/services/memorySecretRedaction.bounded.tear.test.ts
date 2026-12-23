// Redaction ends: every public entry point of memorySecretRedaction.ts returns on the notes the rule
// properties draw first and on every documented credential shape, raw and JSON-escaped.
// The retired oracle owed this as "bounded work" (memorySecretRedaction.ts reads each line a bounded
// number of times); a run that never ends cannot be stopped on the thread that runs it, so the
// notes run in a worker that the test stops past a deadline far above their normal time.
import { expect, test } from "bun:test";
import { sample } from "@anomaly/tear/pbt";
import { SHAPES, anyNote, enc, note, plan, PROSE } from "./memorySecretRedaction.tear.testUtils";

/** Far above the notes' time on a loaded machine (well under a second). */
const DEADLINE_MS = 20_000;

// The notes the rule properties draw first (the same generators and seed), and every documented
// shape alone and with all the others in one note, raw and escaped.
const drawn = [note, anyNote].flatMap((g) =>
  sample(g, { seed: 1, count: 100 }).map(({ value }) =>
    enc(
      plan(value.lines, value.layers)
        .map((p) => p.text)
        .join("\n"),
      value.layers
    )
  )
);
const lines = SHAPES.map((shape) => shape.render("BCDFGHJKLMNPQRSTVWXYZ0123"));
const notes = [
  ...drawn,
  ...[0, 1, 2].flatMap((layers) => [
    ...lines.map((line) => enc(`${line}\n${PROSE[0]}`, layers)),
    enc([...lines, PROSE[0]].join("\n"), layers),
  ]),
];

test(
  "every entry point returns on the drawn notes and every documented shape",
  async () => {
    const worker = new Worker(new URL("./memorySecretRedaction.tear.worker.ts", import.meta.url));
    worker.postMessage(notes);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        new Promise<string>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent<string>) => resolve(event.data);
          worker.onerror = (event) => reject(new Error(event.message));
        }),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("past the deadline"), DEADLINE_MS);
        }),
      ]);
      expect(outcome, "redaction ends").toBe("done");
    } finally {
      clearTimeout(timer);
      worker.terminate();
    }
  },
  DEADLINE_MS + 10_000
);
