/**
 * Generated config rows for the creator tree's tear property tests (creatorTree.ts, taskUtils.ts,
 * workspaceFiltering.ts). Each row is a kind of creator link; `creator` and `parent` index the
 * rows, and an index past the last row names a creator that is gone.
 *
 * The tree rules come from CREATOR_WORKSPACE_ID_DESCRIPTION (src/common/orpc/schemas/workspace.ts)
 * and the sub-agent unification design (decision by Thomas Kosiewski, 2026-12-14, section 4: "a
 * missing or cyclic creator reads as top level"; 2026-12-15: a link counts only when a non-empty
 * string, and a row with an empty id names no workspace).
 */
import { gen } from "@anomaly/tear/pbt";

export const MAX_ROWS = 6;
export const GONE = MAX_ROWS;

export const ROW_KINDS = [
  "user",
  "created",
  "sub-agent",
  "legacy sub-agent",
  "apart",
  "number creator",
  "empty parent",
  "empty id",
] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export interface RowSpec {
  kind: RowKind;
  creator: number;
  parent: number;
  recency: number;
}

export interface TreeRow {
  id: string;
  creatorWorkspaceId?: string | number;
  parentWorkspaceId?: string;
}

export const rowSpec = gen.record({
  kind: gen.constantFrom(...ROW_KINDS),
  creator: gen.int({ min: 0, max: MAX_ROWS }),
  parent: gen.int({ min: 0, max: MAX_ROWS }),
  recency: gen.int({ min: 0, max: 8 }),
});
export const rowSpecs = gen.array(rowSpec, { minLength: 1, maxLength: MAX_ROWS });

export const idOf = (index: number): string => `w${index}`;

export function spec(kind: RowKind, creator = GONE, parent = GONE): RowSpec {
  return { kind, creator, parent, recency: 0 };
}

/**
 * The rows a config holds for the specs. Ids do not repeat, so only the first "empty id" row has
 * an empty id; a later one reads as a user-made row.
 */
export function rowsOf(specs: readonly RowSpec[]): TreeRow[] {
  const blank = specs.findIndex((s) => s.kind === "empty id");
  const link = (index: number) => (index < specs.length ? idOf(index) : `gone${index}`);
  return specs.map((s, index): TreeRow => {
    const id = idOf(index);
    switch (s.kind) {
      case "user":
        return { id };
      case "created":
        return { id, creatorWorkspaceId: link(s.creator) };
      case "sub-agent":
        return { id, creatorWorkspaceId: link(s.creator), parentWorkspaceId: link(s.creator) };
      case "legacy sub-agent":
        return { id, parentWorkspaceId: link(s.creator) };
      case "apart":
        return { id, creatorWorkspaceId: link(s.creator), parentWorkspaceId: link(s.parent) };
      case "number creator":
        return { id, creatorWorkspaceId: 42, parentWorkspaceId: link(s.parent) };
      case "empty parent":
        return { id, parentWorkspaceId: "" };
      case "empty id":
        return index === blank ? { id: "" } : { id };
    }
  });
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The creator a row names: its creator when a non-empty string, else its parent. */
export function claimOf(row: TreeRow): string | undefined {
  return nonEmpty(row.creatorWorkspaceId) ?? nonEmpty(row.parentWorkspaceId);
}

/**
 * The rule's tree creator of each listed row: its claim, when that names another listed row and
 * following claims from the claimed row never comes back to this one.
 */
export function ruleCreators(rows: readonly TreeRow[]): Map<string, string | undefined> {
  const claims = new Map(rows.filter((r) => r.id !== "").map((r) => [r.id, claimOf(r)]));
  const onCycle = (id: string): boolean => {
    let current = claims.get(id);
    for (let step = 0; step <= claims.size && current != null; step++) {
      if (current === id) return true;
      current = claims.get(current);
    }
    return false;
  };
  return new Map(
    [...claims].map(([id, claim]) => [
      id,
      claim != null && claim !== id && claims.has(claim) && !onCycle(id) ? claim : undefined,
    ])
  );
}

/** The documented cases (the oracle's constructed histories), as explicit examples. */
export const DOCUMENTED_ROWS: readonly RowSpec[][] = [
  [spec("user"), spec("created", 0)],
  [spec("user"), spec("created", 0), spec("sub-agent", 1)],
  [spec("user"), spec("legacy sub-agent", 0)],
  [spec("created", GONE)],
  [spec("created", 1), spec("created", 0), spec("created", 0)],
  [spec("created", 0)],
  [spec("user"), spec("user"), spec("apart", 0, 1)],
  [spec("user"), spec("number creator", GONE, 0)],
  [spec("empty id"), spec("empty parent"), spec("created", 1)],
  [spec("sub-agent", GONE), spec("created", 0)],
  [spec("created", 1), spec("created", 2), spec("apart", 0, 3), spec("user")],
  [spec("user"), spec("created", 0), spec("sub-agent", 1), spec("created", 2)],
  [spec("user"), spec("created", 0), spec("created", 1), spec("user"), spec("created", 3)],
];
