// Property tests (tear pbt under bun test) for applyUserPreferencesPatches, the step
// Config.updateUserPreferences writes.
// Authority: api.ts updateUserPreferences ("RFC 7386 merge patches against the stored
// userPreferences, applied in order"); router.test.ts ("merges patches from separate clients and
// null deletes a key", "refuses an invalid value and keeps the stored one", "refuses values that
// loading would discard"); userPreferencesPatch.ts ("an invalid patch would silently delete the
// stored value; refuse it instead"). Decision by the oracle program lead under delegation from
// Thomas Kosiewski, 2026-12-09: a refusal's message says why (the preferences patch is invalid).
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  INVALID,
  besides,
  leavesAfter,
  leavesIn,
  objectFrom,
  patchGen,
  storedGen,
} from "@/common/config/schemas/userPreferences.tearFixtures";
import type { UserPreferences } from "@/common/config/schemas/userPreferences";
import { applyUserPreferencesPatches } from "./userPreferencesPatch";

const SEED = 1;
// The patches cross the wire as JSON, as the oRPC transport carries them.
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

propTest(
  "applyUserPreferencesPatches keeps what the patches do not name",
  { seed: SEED },
  property(storedGen, gen.array(patchGen, { maxLength: 3 }), (stored, patches, cx) => {
    cx.collect(patches.length === 0 ? "no patch" : "patches");
    const result = applyUserPreferencesPatches(
      wire(objectFrom(stored)) as UserPreferences,
      patches.map((patch) => wire(objectFrom(patch)))
    );
    expect(leavesIn(result), "leaves-after-patches").toEqual(leavesAfter(stored, patches));
  })
);

propTest(
  "applyUserPreferencesPatches refuses a sequence whose result fails the schema, saying why",
  { seed: SEED },
  property(
    storedGen,
    gen.array(patchGen, { maxLength: 2 }),
    patchGen,
    gen.int(0, INVALID.length - 1),
    (stored, before, beside, invalidIndex) => {
      const invalid = INVALID[invalidIndex];
      const patches = [...before, [...besides(beside, invalid.path), invalid]];
      let refusal: unknown;
      try {
        applyUserPreferencesPatches(
          wire(objectFrom(stored)) as UserPreferences,
          patches.map((patch) => wire(objectFrom(patch)))
        );
      } catch (error) {
        refusal = error;
      }
      expect(refusal, "refused").toBeInstanceOf(Error);
      expect((refusal as { code?: unknown }).code, "refused-as-bad-request").toBe("BAD_REQUEST");
      const message = (refusal as Error).message;
      expect(/\binvalid\b/i.test(message), "message-says-invalid").toBe(true);
      expect(/\bpreferences?\b|\bpatch(es)?\b/i.test(message), "message-names-the-patch").toBe(
        true
      );
    }
  )
);
