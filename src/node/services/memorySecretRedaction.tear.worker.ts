// The worker of memorySecretRedaction.bounded.tear.test.ts: it runs every public entry point on each
// note it is sent and answers when all are done, so the test can stop a run that never ends.
import {
  addsSecretLike,
  containsSecretLike,
  redactSecretLike,
  redactWithinCap,
} from "./memorySecretRedaction";

declare const self: Worker;

self.onmessage = (event: MessageEvent<string[]>) => {
  for (const note of event.data) {
    redactSecretLike(note);
    containsSecretLike(note);
    addsSecretLike("", note);
    redactWithinCap(note, 64, { cut: false });
    redactWithinCap(note, 64, { cut: true });
  }
  self.postMessage("done");
};
