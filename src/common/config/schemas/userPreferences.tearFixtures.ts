// Test support for the preference writers' tear properties (AppConfigStore.tear.test.ts,
// userPreferencesPatch.tear.test.ts): preference fields as a leaf view, and patches over them.
import { gen } from "@anomaly/tear/pbt";

/** One valid field with two values that normalization keeps as they are. */
interface Leaf {
  path: readonly string[];
  values: readonly [unknown, unknown];
}

// Record keys include one that Object.prototype holds and one that looks like an array index.
// Notification entries are left out: loading drops entries for workspaces the config does not
// hold (config/index.ts dropRemovedWorkspaceNotifications).
export const LEAVES: readonly Leaf[] = [
  { path: ["appearance", "theme"], values: ["dark", "light"] },
  { path: ["appearance", "vimEnabled"], values: [true, false] },
  { path: ["appearance", "terminalFontConfig", "fontSize"], values: [12, 16] },
  { path: ["appearance", "terminalFontConfig", "fontFamily"], values: ["Menlo", "Fira Code"] },
  { path: ["navigation", "launchBehavior"], values: ["dashboard", "new-chat"] },
  { path: ["navigation", "projectOrder"], values: [["/a", "/b"], ["/c"]] },
  { path: ["review", "includeUncommitted"], values: [true, false] },
  { path: ["review", "defaultBaseByProject", "constructor"], values: ["main", "dev"] },
  { path: ["review", "defaultBaseByProject", "10"], values: ["main", "dev"] },
  { path: ["ui", "sidebarFlatMode"], values: [true, false] },
  { path: ["memory", "dreamRunTimeoutMinutes"], values: [0, 30] },
  { path: ["ai", "autoCompactionThresholdByModel", "anthropic:claude-x"], values: [50, 80] },
  {
    path: ["workspaceCreation", "byProject", "/repo/a", "lastRuntimeConfig", "type"],
    values: ["local", "ssh"],
  },
];
export const GROUPS: ReadonlyArray<readonly string[]> = [
  ["appearance"],
  ["appearance", "terminalFontConfig"],
  ["review", "defaultBaseByProject"],
  ["workspaceCreation", "byProject", "/repo/a"],
];

/** One field a patch names: a value sets it, null deletes it (a leaf, or a whole group). */
export interface Entry {
  path: readonly string[];
  value: unknown;
}

const isUnder = (at: readonly string[], prefix: readonly string[]) =>
  prefix.every((key, index) => at[index] === key);

/** Each leaf stored with one of its values, or absent. */
export const storedGen = gen
  .array(gen.constantFrom<0 | 1 | null>(null, 0, 1), {
    minLength: LEAVES.length,
    maxLength: LEAVES.length,
  })
  .map((choices): Entry[] =>
    choices.flatMap((choice, index) =>
      choice === null ? [] : [{ path: LEAVES[index].path, value: LEAVES[index].values[choice] }]
    )
  );

/**
 * A patch's entries: a few leaves set or deleted, then sometimes a group delete. One patch object
 * cannot both delete a group and name a field under it, so such a group delete is left out.
 */
export const patchGen = gen
  .tuple(
    gen.array(
      gen.tuple(gen.int(0, LEAVES.length - 1), gen.constantFrom<0 | 1 | null>(0, 1, null)),
      {
        maxLength: 4,
      }
    ),
    gen.int(0, GROUPS.length * 3)
  )
  .map(([named, groupIndex]): Entry[] => {
    const entries = named
      .filter(([index], at) => named.findIndex(([other]) => other === index) === at)
      .map(([index, choice]) => ({
        path: LEAVES[index].path,
        value: choice === null ? null : LEAVES[index].values[choice],
      }));
    const group = GROUPS[groupIndex];
    return group === undefined || entries.some((entry) => isUnder(entry.path, group))
      ? entries
      : [...entries, { path: group, value: null }];
  });

/**
 * The leaf view after the patches, the writers' rule (api.ts updateUserPreferences: "RFC 7386
 * merge patches against the stored userPreferences, applied in order"): a leaf no patch names
 * keeps its stored value, a set leaf holds the last value set, and a leaf deleted, or under a
 * deleted group, is absent (undefined).
 */
export function leavesAfter(
  stored: readonly Entry[],
  patches: ReadonlyArray<readonly Entry[]>
): unknown[] {
  const leaves: unknown[] = LEAVES.map(() => undefined);
  for (const entry of [...stored, ...patches.flat()]) {
    for (const [index, leaf] of LEAVES.entries()) {
      if (isUnder(leaf.path, entry.path)) leaves[index] = entry.value ?? undefined;
    }
  }
  return leaves;
}

/** The preferences that hold `leaves` (undefined: absent), as the server stores them. */
export function preferencesOf(leaves: readonly unknown[]): Record<string, unknown> {
  return objectFrom(
    LEAVES.flatMap((leaf, index) =>
      leaves[index] === undefined ? [] : [{ path: leaf.path, value: leaves[index] }]
    )
  );
}

/** Each leaf's value in `preferences`, or undefined when it is absent. */
export function leavesIn(preferences: unknown): unknown[] {
  return LEAVES.map((leaf) => {
    let at: unknown = preferences;
    for (const key of leaf.path) {
      at =
        at !== null && typeof at === "object" && Object.hasOwn(at, key)
          ? (at as Record<string, unknown>)[key]
          : undefined;
    }
    return at;
  });
}

/** A preferences object holding `entries`, each name an own member, as JSON.parse builds it. */
export function objectFrom(entries: readonly Entry[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const define = (on: Record<string, unknown>, key: string, value: unknown) =>
    Object.defineProperty(on, key, { value, enumerable: true, writable: true, configurable: true });
  for (const entry of entries) {
    let at = out;
    for (const key of entry.path.slice(0, -1)) {
      const next = Object.hasOwn(at, key) ? at[key] : undefined;
      if (next === null || typeof next !== "object") define(at, key, {});
      at = at[key] as Record<string, unknown>;
    }
    define(at, entry.path[entry.path.length - 1], entry.value);
  }
  return out;
}

/**
 * Values the strict schema refuses: a wrong type, an unknown enum value, or a value loading would
 * discard (router.test.ts "refuses values that loading would discard").
 */
export const INVALID: readonly Entry[] = [
  { path: ["appearance"], value: true },
  { path: ["appearance", "vimEnabled"], value: "yes" },
  { path: ["navigation", "projectOrder"], value: "/a" },
  { path: ["memory", "dreamRunTimeoutMinutes"], value: "30" },
  { path: ["appearance", "theme"], value: "neon" },
  { path: ["navigation", "launchBehavior"], value: "sometimes" },
  { path: ["appearance", "transcriptDensity"], value: "bogus" },
  { path: ["navigation", "projectOrder"], value: ["/a", " "] },
  { path: ["appearance", "terminalFontConfig", "fontFamily"], value: " " },
  { path: ["review", "defaultBaseByProject", "/repo/a"], value: " " },
  { path: ["ai", "globalDefaults", "agentId"], value: " " },
  { path: ["memory", "dreamRunTimeoutMinutes"], value: -1 },
];

/** `patch` without the entries on, above or under `at`, so `at` keeps the value set there. */
export const besides = (patch: readonly Entry[], at: readonly string[]): Entry[] =>
  patch.filter((entry) => !isUnder(entry.path, at) && !isUnder(at, entry.path));
