import { expect, test } from "bun:test";
import { CredentialSealer } from "./credentialSealer";
import type { SealResult } from "./sealProviderCredentials";

const done: SealResult = { status: { state: "protected" }, sealed: 0, kept: [] };

test("changes during a run lead to exactly one more run", async () => {
  const release: Array<() => void> = [];
  const sealer = new CredentialSealer(
    () => new Promise((resolve) => release.push(() => resolve(done)))
  );
  const first = sealer.run();
  void sealer.run();
  void sealer.run();
  expect(release).toHaveLength(1);
  release[0]();
  await Promise.resolve();
  while (release.length < 2) await Promise.resolve();
  release[1]();
  await first;
  expect(release).toHaveLength(2);
  expect(sealer.last).toBe(done);
});

test("a failed run does not reject, and the next change runs again", async () => {
  let runs = 0;
  const sealer = new CredentialSealer(() => {
    runs++;
    return runs === 1 ? Promise.reject(new Error("disk")) : Promise.resolve(done);
  });
  await sealer.run();
  expect(sealer.last).toBeUndefined();
  await sealer.run();
  expect(sealer.last).toBe(done);
});
