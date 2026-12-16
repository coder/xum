// Property test (tear pbt under bun test): the sidebar shows the creator tree restricted to the
// rows it shows. A row nests under its creator in the tree when that creator is shown; without
// one, a sub-agent (a row with a parent link) is hidden and any other row sits at top level, as
// does a row with an empty id. Authority: the sub-agent unification design, section 4 (decision by
// Thomas Kosiewski, 2026-12-14; empty links and ids, 2026-12-15) and #8687 (the sidebar hides a
// sub-agent without a listed creator). Sibling order is not judged.
import { expect } from "bun:test";
import { property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import {
  DOCUMENTED_ROWS,
  rowSpecs,
  rowsOf,
  ruleCreators,
  type TreeRow,
} from "@/common/utils/creatorTreeRows.tearFixture";
import { buildSortedWorkspacesFlat, computeWorkspaceDepthMap } from "./workspaceFiltering";

/** Metadata as a server lists the rows: a load drops a creator that is not a string. */
const metadataOf = (rows: readonly TreeRow[]): FrontendWorkspaceMetadata[] =>
  rows.map((row) => ({
    id: row.id,
    name: `ws-${row.id}`,
    projectName: "project",
    projectPath: "/tear/project",
    namedWorkspacePath: `/tear/src/ws-${row.id}`,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    ...(typeof row.creatorWorkspaceId === "string"
      ? { creatorWorkspaceId: row.creatorWorkspaceId }
      : {}),
    ...(row.parentWorkspaceId != null ? { parentWorkspaceId: row.parentWorkspaceId } : {}),
  }));

type Placement = Record<string, { depth: number; creator: string | null }>;

function expectedSidebar(rows: readonly TreeRow[]): Placement {
  const creators = ruleCreators(metadataOf(rows));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const placed: Placement = {};
  // Bounded: the rule's creators are acyclic, so each call walks at most the row count up.
  const shown = (id: string): boolean => {
    if (id in placed) return true;
    const creator = creators.get(id);
    if (creator != null && shown(creator)) {
      placed[id] = { depth: placed[creator].depth + 1, creator };
      return true;
    }
    if (byId.get(id)?.parentWorkspaceId != null) return false;
    placed[id] = { depth: 0, creator: null };
    return true;
  };
  for (const row of rows) if (row.id !== "") shown(row.id);
  if (byId.has("")) placed[""] = { depth: 0, creator: null };
  return placed;
}

propTest(
  "the sidebar nests each shown row under its shown creator",
  { seed: 1, maxRuns: 200 },
  DOCUMENTED_ROWS.reduce(
    (prop, specs) => prop.example([specs]),
    property(rowSpecs, (specs, cx) => {
      const rows = rowsOf(specs);
      const metadata = metadataOf(rows);
      const recency = Object.fromEntries(specs.map((s, k) => [rows[k].id, s.recency]));
      const flat = buildSortedWorkspacesFlat(metadata, recency);
      const depths = computeWorkspaceDepthMap(flat);
      const placed: Placement = {};
      flat.forEach((row, index) => {
        const depth = depths[row.id];
        // The rows are a pre-order walk: a row sits under the nearest earlier row one level up.
        let creator: string | null = null;
        for (let at = index - 1; depth > 0 && creator == null && at >= 0; at--) {
          if (depths[flat[at].id] === depth - 1) creator = flat[at].id;
        }
        expect(row.id in placed, `${row.id} listed once`).toBe(false);
        placed[row.id] = { depth, creator };
      });
      const expected = expectedSidebar(rows);
      cx.collect(Object.keys(expected).length < rows.length ? "hides a row" : "shows all");
      expect(placed, "sidebar placement").toEqual(expected);
      // The depth map on the listed rows, unsorted, agrees for every shown row.
      const direct = computeWorkspaceDepthMap(metadata);
      for (const [id, place] of Object.entries(expected)) {
        expect(direct[id], `depth of ${id} on the listed rows`).toBe(place.depth);
      }
    })
  )
);
