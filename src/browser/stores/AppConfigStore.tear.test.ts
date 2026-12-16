// Property test (tear pbt under bun test) for AppConfigStore's optimistic preference snapshot.
// Authority: AppConfigStore.ts ("serverSnapshot with the in-flight, then queued, preference
// patches applied"); AppConfigStore.test.ts ("a pending patch ... survives a refetch"); api.ts
// updateUserPreferences ("RFC 7386 merge patches against the stored userPreferences, applied in
// order"); TerminalEditorSection.tsx ("a merge patch keeps omitted fields"). Maintainer decision of
// 2026-12-06 (Thomas Kosiewski): the snapshot a client shows before the write is the one it shows
// once the server has stored the patches.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createTestApiClient, createTestConfig } from "@/browser/testUtils";
import type { UserPreferences } from "@/common/config/schemas/userPreferences";
import {
  leavesAfter,
  leavesIn,
  objectFrom,
  patchGen,
  preferencesOf,
  storedGen,
} from "@/common/config/schemas/userPreferences.tearFixtures";
import { AppConfigStore, type UserPreferencesPatch } from "./AppConfigStore";

const SEED = 1;

/** JSON equality: member order ignored. */
function canon(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return ["arr", v.map(walk)];
    if (v !== null && typeof v === "object") {
      return [
        "obj",
        Object.keys(v)
          .sort()
          .map((k) => [k, walk((v as Record<string, unknown>)[k])]),
      ];
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

propTest(
  "AppConfigStore shows the preferences the server stores, before and after the write",
  { seed: SEED },
  property(
    storedGen,
    gen.array(patchGen, { minLength: 1, maxLength: 3 }),
    async (stored, patches, cx) => {
      cx.collect(patches.length > 1 ? "batched" : "one patch");
      // The server stores what the writers' rule gives for the patches it has received
      // (userPreferencesPatch.tear.test.ts holds Config's step to that rule), and holds the first
      // write until the test has read the optimistic snapshot.
      let server = preferencesOf(leavesAfter(stored, [])) as UserPreferences;
      let received = 0;
      const held = Promise.withResolvers<void>();
      const client = createTestApiClient({
        config: {
          getConfig: () =>
            Promise.resolve(createTestConfig({ userPreferences: structuredClone(server) })),
          updateUserPreferences: async (input: { patches: unknown[] }) => {
            await held.promise;
            received += input.patches.length;
            server = preferencesOf(
              leavesAfter(stored, patches.slice(0, received))
            ) as UserPreferences;
          },
          onConfigChanged: () => Promise.reject(new Error("no config changes")),
        },
      });
      // A failed first read would retry on this wait; it never ends, so no timer runs.
      const store = new AppConfigStore(() => new Promise<void>(() => undefined));
      store.setClient(client);
      await store.refresh();
      for (const patch of patches)
        store.updateUserPreferences(objectFrom(patch) as UserPreferencesPatch);
      const optimistic = store.getSnapshot()?.userPreferences;
      held.resolve();
      await store.flushUserPreferences();
      const shown = store.getSnapshot()?.userPreferences;
      store.setClient(null);
      expect(received, "every-patch-sent").toBe(patches.length);
      expect(leavesIn(optimistic), "optimistic-leaves-after-patches").toEqual(
        leavesAfter(stored, patches)
      );
      expect(canon(optimistic), "optimistic-is-shown").toBe(canon(shown));
      expect(canon(shown), "shown-is-stored").toBe(canon(server));
    }
  )
);
