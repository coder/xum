// The worker of providerOutputSanitization.bounded.tear.test.ts: it sanitizes every string and
// built tool output it is sent, twice, plus 100,000-level trees, and answers when all are done, so
// the test can stop a walk that never ends.
import { sanitizeUnknownForProviderOutput } from "./providerOutputSanitization";
import { type Plan, build, newContext } from "./providerOutputSanitization.tear.testUtils";

declare const self: Worker;

const DEEPEST = 100_000;

self.onmessage = (event: MessageEvent<{ strings: string[]; plans: Plan[] }>) => {
  for (const value of event.data.strings) {
    sanitizeUnknownForProviderOutput(sanitizeUnknownForProviderOutput(value));
  }
  for (const plan of event.data.plans) {
    const { input } = build(plan, newContext());
    sanitizeUnknownForProviderOutput(sanitizeUnknownForProviderOutput(input));
  }
  let clean: unknown = "plain text";
  let dirty: unknown = `${"x".repeat(20)}\u0000`;
  for (let level = 0; level < DEEPEST; level += 1) {
    clean = { k: clean };
    dirty = [dirty];
  }
  sanitizeUnknownForProviderOutput(clean);
  sanitizeUnknownForProviderOutput(dirty);
  self.postMessage("done");
};
