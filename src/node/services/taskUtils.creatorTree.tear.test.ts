// Property tests (tear pbt under bun test) for the creator tree's config readers: every reader of
// "who created this workspace" reads one acyclic tree, and a removal moves the workspaces that
// named the removed one to its own creator, so each keeps its nearest living creator. Authority:
// the sub-agent unification design, section 4 (decision by Thomas Kosiewski, 2026-12-14; empty
// links and ids, 2026-12-15), CREATOR_WORKSPACE_ID_DESCRIPTION, and the archive's deepest-first
// cascade (workspaceService.ts archiveWithDescendants, #4477).
import { expect } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { ProjectConfig, Workspace } from "@/common/types/project";
import {
  buildCreatorTree,
  creatorDepthOf,
  listCreatorDescendants,
} from "@/common/utils/creatorTree";
import {
  claimOf,
  DOCUMENTED_ROWS,
  idOf,
  MAX_ROWS,
  rowSpecs,
  rowsOf,
  ruleCreators,
  spec,
  type RowSpec,
  type TreeRow,
} from "@/common/utils/creatorTreeRows.tearFixture";
import { Config } from "@/node/config";
import { relinkCreatedWorkspaces } from "@/node/config/creatorWorkspaceIds";
import { HistoryService } from "@/node/services/historyService";
import { SessionUsageService } from "@/node/services/sessionUsageService";
import { getTaskDepthFromConfig, listArchiveCascadeOrder, rollupCreatorOf } from "./taskUtils";

type LoadedConfig = ReturnType<Config["loadConfigOrDefault"]>;
const PROJECT = "/tear/project";

const projectsOf = (rows: readonly TreeRow[]): Map<string, ProjectConfig> =>
  new Map([
    [
      PROJECT,
      { workspaces: rows.map((row) => ({ ...row, path: `/tear/src/${row.id}` })) as Workspace[] },
    ],
  ]);
const configOf = (projects: Map<string, ProjectConfig>) =>
  ({ projects }) as unknown as LoadedConfig;
const rowsIn = (projects: Map<string, ProjectConfig>) =>
  [...projects.values()].flatMap((project) => project.workspaces) as TreeRow[];

/** The chain of creators above `id`, nearest first, by `creatorOf`; bounded by the row count. */
function ancestorsBy(creatorOf: (id: string) => string | undefined, id: string): string[] {
  const chain: string[] = [];
  for (let at = creatorOf(id); at != null && chain.length <= MAX_ROWS; at = creatorOf(at))
    chain.push(at);
  return chain;
}

/** Law "one tree" on the config readers, for the rows the config holds now. */
function expectOneTree(projects: Map<string, ProjectConfig>): void {
  const rows = rowsIn(projects);
  const cfg = configOf(projects);
  const ids = rows.map((row) => row.id).filter((id) => id !== "");
  const rule = ruleCreators(rows);
  const tree = buildCreatorTree(rows);
  const creatorOf = (id: string) => rollupCreatorOf(cfg, id);
  // The creators first, for every row: a reader that walks a cyclic tree would never return.
  for (const id of ids) {
    // rollupCreatorOf is the rule's creator: the claim, when it names another listed row on no cycle.
    expect(creatorOf(id) ?? null, `rollup creator of ${id}`).toBe(rule.get(id) ?? null);
    expect(tree.creatorById.get(id) ?? null, `tree creator of ${id}`).toBe(rule.get(id) ?? null);
  }
  for (const id of ids) {
    const ancestors = ancestorsBy(creatorOf, id);
    // Acyclic: no chain revisits a row, so it ends within the row count.
    expect(new Set([id, ...ancestors]).size, `acyclic above ${id}`).toBe(ancestors.length + 1);
    // Depth is the number of creator hops.
    expect(getTaskDepthFromConfig(cfg, id), `depth of ${id}`).toBe(ancestors.length);
    expect(creatorDepthOf(tree, id), `tree depth of ${id}`).toBe(ancestors.length);
    // Each creator's children, in row order.
    expect(tree.childrenById.get(id) ?? [], `children of ${id}`).toEqual(
      ids.filter((other) => creatorOf(other) === id)
    );
    // The cascade lists exactly the descendants, each before every row it descends from.
    const descendants = ids.filter((other) => ancestorsBy(creatorOf, other).includes(id)).sort();
    const cascade = listArchiveCascadeOrder(cfg, id);
    expect([...cascade].sort(), `cascade of ${id}`).toEqual(descendants);
    cascade.forEach((member, at) => {
      const above = ancestorsBy(creatorOf, member);
      expect(
        cascade.slice(0, at).filter((earlier) => above.includes(earlier)),
        `${member} archived before its creators`
      ).toEqual([]);
    });
    // The descendant walk: each after its creator, with the direct child of the root above it.
    const walk = listCreatorDescendants(tree, id);
    expect(walk.map((d) => d.id).sort(), `walk of ${id}`).toEqual(descendants);
    walk.forEach((d, at) => {
      expect(creatorOf(d.id), `walk creator of ${d.id}`).toBe(d.creatorId);
      if (d.creatorId !== id)
        expect(
          walk.slice(0, at).map((e) => e.id),
          `walk order at ${d.id}`
        ).toContain(d.creatorId);
      const chain = [d.id, ...ancestorsBy(creatorOf, d.id)];
      expect(d.subtreeId, `walk subtree of ${d.id}`).toBe(chain[chain.indexOf(id) - 1]);
    });
  }
}

propTest(
  "every config reader reads one acyclic creator tree",
  { seed: 1 },
  DOCUMENTED_ROWS.reduce(
    (prop, specs) => prop.example([specs]),
    property(rowSpecs, (specs, cx) => {
      const rows = rowsOf(specs);
      cx.collect([...ruleCreators(rows).values()].some((c) => c != null) ? "nested" : "flat");
      expectOneTree(projectsOf(rows));
    })
  )
);

/**
 * Law "usage reaches the nearest living creator", on the links: removing a row moves every row
 * that names it to the removed row's creator in the tree (and reports them as moved), or leaves
 * them as they are when it has none; nothing else changes, and the readers still read one tree.
 */
propTest(
  "a removal moves the rows that named the removed one to its creator",
  { seed: 1 },
  [
    [
      [spec("user"), spec("created", 0), spec("created", 1)],
      [1, 2],
    ],
    [
      [spec("user"), spec("created", 0), spec("sub-agent", 1)],
      [2, 1],
    ],
    [
      [spec("user"), spec("created", 0)],
      [0, 1],
    ],
    [
      [spec("created", 2), spec("created", 0), spec("created", 1)],
      [0, 1],
    ],
    [[spec("user"), spec("created", 0), spec("created", 1), spec("user"), spec("created", 3)], [1]],
    [
      [spec("user"), spec("user"), spec("apart", 0, 1)],
      [0, 2],
    ],
    [
      [spec("user"), spec("legacy sub-agent", 0), spec("created", 1)],
      [1, 0],
    ],
  ].reduce(
    (prop, [specs, removals]) => prop.example([specs as RowSpec[], removals as number[]]),
    property(
      rowSpecs,
      gen.array(gen.int({ min: 0, max: MAX_ROWS - 1 }), { maxLength: MAX_ROWS }),
      (specs, removals, cx) => {
        const projects = projectsOf(rowsOf(specs));
        for (const index of removals) {
          const removed = idOf(index);
          const before = rowsIn(projects).map((row) => ({ ...row }));
          if (!before.some((row) => row.id === removed)) continue;
          const creator = rollupCreatorOf(configOf(projects), removed);
          const claimers = before
            .filter((row) => row.id !== removed && claimOf(row) === removed)
            .map((row) => row.id);
          const rule = ruleCreators(before);
          const ancestorsBefore = new Map(
            before.map((row) => [row.id, ancestorsBy((id) => rule.get(id), row.id)])
          );
          const moved = relinkCreatedWorkspaces(projects, removed);
          for (const project of projects.values()) {
            project.workspaces = project.workspaces.filter((row) => row.id !== removed);
          }
          cx.collect(creator == null ? "to top level" : claimers.length > 0 ? "moved up" : "leaf");
          // A claimer is never the creator: that would close a cycle through the removed row.
          expect([...moved].sort(), `moved by removing ${removed}`).toEqual(
            creator == null ? [] : claimers.sort()
          );
          for (const row of rowsIn(projects)) {
            const was = before.find((b) => b.id === row.id);
            if (was == null) throw new Error(`row ${row.id} appeared on removing ${removed}`);
            const expected =
              creator != null && claimers.includes(row.id)
                ? { ...was, creatorWorkspaceId: creator }
                : was;
            expect(row, `row ${row.id} after removing ${removed}`).toEqual(expected);
          }
          // Each row keeps its creators but the removed one, its nearest living creator now. A row
          // whose chain ends on a cycle is left out: a removal can break the cycle above it.
          const listed = new Set(before.map((row) => row.id));
          const onCycle = (id: string) =>
            rule.get(id) == null &&
            listed.has(claimOf(before.find((row) => row.id === id) ?? { id }) ?? "");
          const after = ruleCreators(rowsIn(projects));
          for (const row of rowsIn(projects).filter((r) => r.id !== "")) {
            const chain = ancestorsBefore.get(row.id) ?? [];
            if (onCycle(chain.at(-1) ?? row.id)) continue;
            expect(
              ancestorsBy((id) => after.get(id), row.id),
              `creators of ${row.id} after removing ${removed}`
            ).toEqual(chain.filter((id) => id !== removed));
          }
          expectOneTree(projects);
        }
      }
    )
  )
);

const MODEL = "anthropic:claude-opus-5-5";
const usageOf = (tokens: number) => ({
  input: { tokens },
  output: { tokens: 0 },
  cached: { tokens: 0 },
  cacheCreate: { tokens: 0 },
  reasoning: { tokens: 0 },
});
const inputTokensOf = (byModel: Record<string, { input: { tokens: number } }> | undefined) =>
  Object.values(byModel ?? {}).reduce((sum, usage) => sum + usage.input.tokens, 0);

/** A config.json on a temporary root with the rows, loaded by a real Config, and its usage service. */
async function withRoot(
  rows: readonly TreeRow[],
  run: (config: Config, usage: SessionUsageService) => Promise<void>
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tear-creator-tree-"));
  try {
    const workspaces = rows.map((row) => ({
      ...row,
      name: row.id,
      path: path.join(dir, "src", row.id),
      runtimeConfig: { type: "local" },
    }));
    await fs.writeFile(
      path.join(dir, "config.json"),
      JSON.stringify({ projects: [[PROJECT, { trusted: true, workspaces }]] })
    );
    const config = new Config(dir);
    await run(config, new SessionUsageService(config, new HistoryService(config)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Laws "one tree" (the projection) and "usage reaches the nearest living creator": a workspace's
 * open-usage projection holds, per direct child, the count and the ledgers of that child's subtree
 * members that spent; between a removal's rollup into its creator and its config write, the removed
 * workspace counts once, through that creator. Usage is input tokens 2^k, so each sum names its rows.
 */
propTest(
  "each projection counts its subtrees' ledgers once, also mid-removal",
  { seed: 1, maxRuns: 12 },
  [
    [[spec("user"), spec("created", 0), spec("sub-agent", 1)], [true, true, true], 2],
    [[spec("user"), spec("created", 0), spec("created", 1)], [false, true, false], 1],
    [
      [spec("user"), spec("created", 0), spec("created", 1), spec("user"), spec("created", 3)],
      [true, true, true, true, true],
      2,
    ],
  ].reduce(
    (prop, [specs, ran, leaf]) =>
      prop.example([specs as RowSpec[], ran as boolean[], leaf as number]),
    property(
      rowSpecs.map((specs) =>
        specs.map((s) =>
          s.kind === "user" || s.kind === "sub-agent" ? s : { ...s, kind: "created" as const }
        )
      ),
      gen.array(gen.bool(), { minLength: MAX_ROWS, maxLength: MAX_ROWS }),
      gen.int({ min: 0, max: MAX_ROWS - 1 }),
      async (specs, ran, leaf, cx) => {
        const rows = rowsOf(specs);
        const tokens = new Map(rows.map((row, k) => [row.id, ran[k] ? 2 ** k : 0]));
        await withRoot(rows, async (config, usage) => {
          // The loaded tree is the rule's, so no reader below walks a cycle.
          const rule = ruleCreators(rows);
          for (const row of rows) {
            expect(
              rollupCreatorOf(config.loadConfigOrDefault(), row.id) ?? null,
              `loaded creator of ${row.id}`
            ).toBe(rule.get(row.id) ?? null);
          }
          for (const [id, t] of tokens) if (t > 0) await usage.recordUsage(id, MODEL, usageOf(t));
          const ids = rows.map((row) => row.id);
          const expectProjections = async (
            label: string,
            ledgers: Map<string, number>,
            rolledUp?: string
          ) => {
            const creatorOf = (id: string) => rollupCreatorOf(config.loadConfigOrDefault(), id);
            for (const id of ids) {
              const children = ids.filter((c) => creatorOf(c) === id);
              const expected: Record<string, { workspaceCount: number; inputTokens: number }> = {};
              for (const child of children) {
                const members = [
                  child,
                  ...ids.filter((m) => ancestorsBy(creatorOf, m).includes(child)),
                ];
                const counted = members.filter((m) => m !== rolledUp && (ledgers.get(m) ?? 0) > 0);
                if (counted.length > 0) {
                  expected[child] = {
                    workspaceCount: counted.length,
                    inputTokens: counted.reduce((sum, m) => sum + (ledgers.get(m) ?? 0), 0),
                  };
                }
              }
              const { children: got } = await usage.getOpenSubagentUsage(id);
              const view = Object.fromEntries(
                Object.entries(got).map(([c, s]) => [
                  c,
                  { workspaceCount: s.workspaceCount, inputTokens: inputTokensOf(s.byModel) },
                ])
              );
              expect(view, `${label}: projection of ${id}`).toEqual(expected);
            }
          };
          await expectProjections("loaded", tokens);
          // A leaf with a creator, removed in removal's order: rollup, projections, config write.
          const removed = idOf(leaf);
          const creator = rollupCreatorOf(config.loadConfigOrDefault(), removed);
          cx.collect(creator == null ? "no removal" : "mid-removal");
          if (
            creator == null ||
            listArchiveCascadeOrder(config.loadConfigOrDefault(), removed).length > 0
          )
            return;
          const ledger = await usage.getSessionUsage(removed);
          await usage.rollUpUsageIntoParent(creator, removed, ledger?.byModel ?? {});
          const creatorLedger = (tokens.get(creator) ?? 0) + (tokens.get(removed) ?? 0);
          const folded = new Map(tokens).set(creator, creatorLedger);
          await expectProjections("rolled up", folded, removed);
          expect(
            inputTokensOf((await usage.getSessionUsage(creator))?.byModel),
            "creator's ledger after the rollup"
          ).toBe(creatorLedger);
        });
      }
    )
  )
);
