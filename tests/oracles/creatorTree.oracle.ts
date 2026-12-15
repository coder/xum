/**
 * This oracle owns the creator tree's promise: every reader of "who created this workspace" sees
 * one acyclic tree, and a removal never strands or double-counts a workspace's cost. It is checked
 * on the sidebar's nesting, the task depth, the archive cascade order, the removal rollup's
 * creator and the open-usage projection that a real `Config` and `SessionUsageService` return. It
 * owns the tree and its depth and descendant walks in `creatorTree.ts`, the config readers in
 * `taskUtils.ts`, the sidebar's placement in `workspaceFiltering.ts`, the projection's
 * per-descendant read and `relinkCreatedWorkspaces`. Messaging's root and ancestry walks
 * (`creatorRootOf`, `isCreatorDescendant`) serve a relation the laws do not name.
 *
 * ```ts
 * getTaskDepthFromConfig(cfg, "target") // → 1 for a task(kind: "workspace") target of a root
 * listArchiveCascadeOrder(cfg, "root") // → its creator descendants, each before its creator
 * getOpenSubagentUsage("root") // → the target's subtree usage, counted once
 * computeWorkspaceDepthMap(buildSortedWorkspacesFlat(meta, recency)) // → target at depth 1, under root
 * removeWorkspace("middle") // → middle's workspaces now under root; their later usage reaches root
 * ```
 *
 * Why does `root → middle → target` keep `target`'s cost at `root` when `middle` goes first?
 * `target` stores `creatorWorkspaceId: "middle"`, and once middle's row is gone no row says that
 * middle was root's. A reader that walks the stored link reads target as top level, so target's
 * spend leaves root's Costs tab and, on target's own removal, rolls up nowhere.
 *
 * Three parts make the behavior. The claim: a row names its creator with `creatorWorkspaceId`
 * when that is a non-empty string, else, as a legacy sub-agent, with `parentWorkspaceId` when
 * that is a non-empty string; a row with an empty id names no workspace, so no claim reaches it,
 * and it sits at top level. The
 * tree: a claim is an edge when it names another listed row and the row is on no claim cycle, so
 * a creator that is gone, the row itself and every cycle member read as top level, and a row that
 * only points into a cycle still nests under the member it names. The move: removing a row moves
 * every row that names it to the removed row's own creator in the tree, in the same write, and
 * its usage to that creator's ledger.
 *
 * For every config, nesting, depth, the archive cascade and cost rollup read the same acyclic
 * creator tree ("one tree"). The sidebar shows the tree restricted to the rows it shows, where a
 * sub-agent without a shown creator is hidden and any other row without one sits at top level;
 * the depth is the number of creator hops; the cascade lists exactly the descendants, each before
 * its creator; a removal rolls up into the creator; and each direct child's projection holds its
 * subtree's ledgers. For every removal order, each workspace's usage reaches its nearest living
 * creator exactly once ("usage reaches the nearest living creator"): after each removal the
 * removed row's ledger sits in its creator's ledger and nowhere else, and between the rollup and
 * the row's removal from config the projections count it once, through that creator. A broken
 * law shows as a created workspace at top level, a tree that hits no depth limit, an archive that
 * leaves a created workspace behind, or a Costs tab that loses or repeats a removed one's spend.
 *
 * The model reads the rows the plan writes and builds its own tree by following claims, and for
 * the removals it keeps each row's claim and ledger and moves them as the law says. The driver
 * writes `config.json` on a temporary root, loads it through `Config` (whose load backfill drops a
 * malformed creator and copies a sub-agent's parent), records distinct usage (input tokens 2^k)
 * for each row, and reads every reader for every row. For the removals it runs removal's own
 * steps in removal's order: the rollup into `rollupCreatorOf`'s creator, the projections at that
 * point, `Config.removeWorkspace` (which moves the links), the session directory's deletion, and
 * the projections again. Constructed histories bring created workspaces, sub-agents under them,
 * legacy sub-agents, gone creators, cycles, self-links, rows whose creator and parent differ,
 * malformed creators, empty parents beside a row with an empty id, hidden sub-agents, creators
 * removed first and refused removals.
 *
 * Limits. One project key, no repeated id and no side chat (a different link). Sibling order in
 * the sidebar is not judged, only each row's creator and depth. A removal that the sub-agent rule
 * refuses (a row names the removed one as its parent) is not driven: removal refuses it before any
 * effect. The removal steps run without `WorkspaceService.remove` and its runtime; the timing
 * rollup and the archive's per-row effects are not observed, and the cascade's active check reads
 * live state this driver does not have. A row with an empty id records no usage and is not
 * removed, and the readers other than the sidebar are not asked about it.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  buildSortedWorkspacesFlat,
  computeWorkspaceDepthMap,
} from "@/browser/utils/ui/workspaceFiltering";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { Config } from "@/node/config";
import { HistoryService } from "@/node/services/historyService";
import { SessionUsageService } from "@/node/services/sessionUsageService";
import {
  getTaskDepthFromConfig,
  listArchiveCascadeOrder,
  rollupCreatorOf,
} from "@/node/services/taskUtils";

const DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-14: decision 5 of the sub-agent unification design, section 4 (the creatorTree oracle and its two laws), with decision 3 (former kind: workspace targets join the creator's tree for cost, depth, cascade and messaging)";
const EMPTY_IDS_DECISION =
  "Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-15: a parent link counts only when a non-empty string, and a row with an empty id names no workspace";
const EMPTY_ID_LIMIT = "A row with an empty id records no usage and is not removed.";
const TREE_RULES =
  'CREATOR_WORKSPACE_ID_DESCRIPTION (src/common/orpc/schemas/workspace.ts) and the design\'s section 4: "a missing or cyclic creator reads as top level"; #8687 (merged): the sidebar hides a sub-agent without a listed creator and shows any other such row at top level';
const ONE_TREE = "one tree";
const ONE_TREE_STATEMENT =
  "For every config, nesting, depth, the archive cascade and cost rollup read the same acyclic creator tree: a row's creator is its creatorWorkspaceId when a non-empty string, else its parentWorkspaceId when a non-empty string, and that link counts when it names another listed row on no claim cycle. A row with an empty id names no workspace: it is no row's creator, it sits at top level in the sidebar, and the other readers are not asked about it. The sidebar shows the tree restricted to its shown rows (a sub-agent without a shown creator is hidden, any other such row sits at top level); getTaskDepthFromConfig is the number of creator hops; listArchiveCascadeOrder lists exactly the descendants, each before its creator; rollupCreatorOf is the creator; and getOpenSubagentUsage holds, per direct child, its subtree's workspace count and ledgers.";
const REACHES = "usage reaches the nearest living creator";

// ---------------------------------------------------------------------------------------------
// Histories

const MAX_ROWS = 6;
const ROW_KINDS = [
  "user",
  "created",
  "sub-agent",
  "legacy sub-agent",
  "apart",
  "malformed",
] as const;
type RowKind = (typeof ROW_KINDS)[number];
/**
 * What a "malformed" row gets wrong: a number for `creatorWorkspaceId` beside a parent, an empty
 * `parentWorkspaceId` (a blanked sub-agent marker), or an empty `id` (a row that names no
 * workspace; the plan keeps one per history, since ids do not repeat).
 */
const FLAWS = ["number creator", "empty parent", "empty id"] as const;
type Flaw = (typeof FLAWS)[number];
/**
 * One config row. `creator` and `parent` index the rows; an index past the last row is a creator
 * that is gone. Which fields the row writes follows its kind: a user-made row writes none, a
 * created one (a task(kind: "workspace") target) only `creatorWorkspaceId`, a sub-agent both
 * with one value, a legacy sub-agent only `parentWorkspaceId`, an "apart" row both with different
 * values, and a "malformed" row what its `flaw` says.
 */
interface RowHistory {
  kind: RowKind;
  creator: number;
  parent: number;
  /** Read only by a "malformed" row. */
  flaw: Flaw;
  recency: number;
  /**
   * Whether the workspace ran: "idle" for one that never did (no ledger), "unreadable" for one
   * whose history cannot be read, so its usage is unknown.
   */
  session: Session;
}
const SESSIONS = ["ran", "idle", "unreadable"] as const;
type Session = (typeof SESSIONS)[number];
interface History {
  rows: RowHistory[];
  /** Row indexes to remove in this order; a repeat, an index past the rows or a refused one is skipped. */
  removals: number[];
}

const rowArb: fc.Arbitrary<RowHistory> = fc.record({
  kind: fc.constantFrom(...ROW_KINDS),
  creator: fc.nat({ max: MAX_ROWS }),
  parent: fc.nat({ max: MAX_ROWS }),
  flaw: fc.constantFrom(...FLAWS),
  recency: fc.nat({ max: 40 }),
  session: fc.constantFrom(...SESSIONS),
});
const historyArb: fc.Arbitrary<History> = fc.record({
  rows: fc.array(rowArb, { minLength: 1, maxLength: MAX_ROWS }),
  removals: fc.array(fc.nat({ max: MAX_ROWS - 1 }), { maxLength: MAX_ROWS }),
});
/** Removal reads the removed workspace's ledger, so its histories leave out unreadable ones. */
const removalHistoryArb: fc.Arbitrary<History> = fc.record({
  rows: fc.array(
    fc.record({
      kind: fc.constantFrom(...ROW_KINDS),
      creator: fc.nat({ max: MAX_ROWS }),
      parent: fc.nat({ max: MAX_ROWS }),
      flaw: fc.constantFrom(...FLAWS),
      recency: fc.nat({ max: 40 }),
      session: fc.constantFrom("ran" as const, "idle" as const),
    }),
    { minLength: 1, maxLength: MAX_ROWS }
  ),
  removals: fc.array(fc.nat({ max: MAX_ROWS - 1 }), { maxLength: MAX_ROWS }),
});

// ---------------------------------------------------------------------------------------------
// Plan

const idOf = (index: number): string => `wks${String(index).padStart(7, "0")}`;
const goneIdOf = (index: number): string => `gon${String(index).padStart(7, "0")}`;

/** A config row as the plan writes it to config.json. */
interface PlanRow {
  /** "" for a row with an empty id; the model and the checks key rows by it. */
  id: string;
  /** The row's own name, also its checkout's folder: unique, unlike an empty id. */
  name: string;
  creatorWorkspaceId?: string | number;
  parentWorkspaceId?: string;
  recency: number;
  /**
   * This row's own usage: input tokens, distinct powers of two, so every sum names its rows; 0 for
   * a row that never ran or whose history cannot be read.
   */
  tokens: number;
  /** Its chat history cannot be read (mode 000), as after a damaged or foreign-owned file. */
  unreadable: boolean;
}
interface Plan {
  rows: PlanRow[];
  /** The removals that the sub-agent rule admits, in order. */
  removals: string[];
  /** Generated removals the sub-agent rule refuses (a remaining row names the target as parent). */
  refused: number;
}

function linksOf(
  row: RowHistory,
  rowCount: number
): Pick<PlanRow, "creatorWorkspaceId" | "parentWorkspaceId"> {
  if (row.kind === "malformed" && row.flaw === "empty parent") return { parentWorkspaceId: "" };
  // A row with an empty id writes no link: it sits at top level wherever load leaves it.
  if (row.kind === "malformed" && row.flaw === "empty id") return {};
  const link = (index: number) => (index < rowCount ? idOf(index) : goneIdOf(index));
  switch (row.kind) {
    case "user":
      return {};
    case "created":
      return { creatorWorkspaceId: link(row.creator) };
    case "sub-agent":
      return { creatorWorkspaceId: link(row.creator), parentWorkspaceId: link(row.creator) };
    case "legacy sub-agent":
      return { parentWorkspaceId: link(row.creator) };
    case "apart":
      return { creatorWorkspaceId: link(row.creator), parentWorkspaceId: link(row.parent) };
    case "malformed":
      return { creatorWorkspaceId: 42, parentWorkspaceId: link(row.parent) };
  }
}

/**
 * Removal's own legality, decided here: a workspace that a remaining row names as its parent has
 * sub-agents, and removal refuses it before any effect (workspaceService.ts
 * DESCENDANT_WORKSPACE_REMOVE_ERROR). Every other removal is admitted.
 */
function resolve(history: History): Plan {
  // Ids do not repeat, so only the first row whose flaw is an empty id gets one; a later one
  // writes the number creator instead.
  const blankIndex = history.rows.findIndex(
    (row) => row.kind === "malformed" && row.flaw === "empty id"
  );
  const rows = history.rows.map((generated, index): PlanRow => {
    const blank = index === blankIndex;
    const row: RowHistory =
      generated.kind === "malformed" && generated.flaw === "empty id" && !blank
        ? { ...generated, flaw: "number creator" }
        : generated;
    return {
      id: blank ? "" : idOf(index),
      name: idOf(index),
      ...linksOf(row, history.rows.length),
      recency: row.recency,
      // EMPTY_ID_LIMIT: a row with an empty id records no usage.
      tokens: row.session === "ran" && !blank ? 2 ** index : 0,
      unreadable: row.session === "unreadable" && !blank,
    };
  });
  const living = new Set(rows.map((row) => row.id));
  const removals: string[] = [];
  let refused = 0;
  for (const index of history.removals) {
    const id = idOf(index);
    if (!living.has(id)) continue;
    const hasSubAgents = rows.some(
      (row) => row.id !== id && living.has(row.id) && row.parentWorkspaceId === id
    );
    if (hasSubAgents) {
      refused += 1;
      continue;
    }
    living.delete(id);
    removals.push(id);
  }
  return { rows, removals, refused };
}

// ---------------------------------------------------------------------------------------------
// Model

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * The creator a row names (TREE_RULES, EMPTY_IDS_DECISION): its creator when a non-empty string,
 * else its parent when a non-empty string.
 */
function claimOf(
  row: Pick<PlanRow, "creatorWorkspaceId" | "parentWorkspaceId">
): string | undefined {
  return nonEmpty(row.creatorWorkspaceId) ?? nonEmpty(row.parentWorkspaceId);
}

/** The rows that name a workspace: every row but one with an empty id (EMPTY_IDS_DECISION). */
const listedRows = (rows: readonly PlanRow[]): PlanRow[] => rows.filter((row) => row.id !== "");

/**
 * The tree over the listed rows' claims (TREE_RULES): a claim is an edge when it names another
 * listed row and following claims from the claimed row never comes back to this one. That walk
 * is the cycle test; production finds cycles another way.
 */
function treeOf(claims: ReadonlyMap<string, string | undefined>): Map<string, string> {
  const onCycle = (id: string): boolean => {
    let current = claims.get(id);
    for (let step = 0; step <= claims.size && current != null && claims.has(current); step++) {
      if (current === id) return true;
      current = claims.get(current);
    }
    return false;
  };
  const tree = new Map<string, string>();
  for (const [id, claim] of claims) {
    if (claim != null && claim !== id && claims.has(claim) && !onCycle(id)) tree.set(id, claim);
  }
  return tree;
}

function depthIn(tree: ReadonlyMap<string, string>, id: string): number {
  let depth = 0;
  for (let creator = tree.get(id); creator != null; creator = tree.get(creator)) depth += 1;
  return depth;
}

function isBelow(tree: ReadonlyMap<string, string>, ancestor: string, id: string): boolean {
  for (let creator = tree.get(id); creator != null; creator = tree.get(creator)) {
    if (creator === ancestor) return true;
  }
  return false;
}

/** Each workspace below `root`, keyed by the child of root whose subtree holds it. */
function subtreesOf(tree: ReadonlyMap<string, string>, ids: readonly string[], root: string) {
  const subtrees = new Map<string, string[]>();
  for (const child of ids.filter((id) => tree.get(id) === root)) {
    subtrees.set(child, [child, ...ids.filter((id) => isBelow(tree, child, id))]);
  }
  return subtrees;
}

interface SubtreeUsage {
  workspaceCount: number;
  inputTokens: number;
}
type Projection = Record<string, SubtreeUsage>;

/**
 * The open-usage projection of `root`: per direct child, the count and the sum of the ledgers of
 * its subtree's workspaces that hold usage, leaving out one whose usage is already in its
 * creator's ledger (`rolledUp`, between a removal's rollup and its config write). A workspace with
 * an empty ledger adds nothing, as the Costs tab counts only workspaces that spent, and so does one
 * whose history cannot be read: one unreadable workspace never hides its siblings' spend
 * (sessionUsageService.ts readProjectionView).
 */
function projectionOf(
  tree: ReadonlyMap<string, string>,
  ids: readonly string[],
  root: string,
  ledgers: ReadonlyMap<string, number>,
  rolledUp?: string
): Projection {
  const projection: Projection = {};
  for (const [child, members] of subtreesOf(tree, ids, root)) {
    const counted = members.filter((id) => id !== rolledUp && (ledgers.get(id) ?? 0) > 0);
    if (counted.length === 0) continue;
    projection[child] = {
      workspaceCount: counted.length,
      inputTokens: counted.reduce((sum, id) => sum + (ledgers.get(id) ?? 0), 0),
    };
  }
  return projection;
}

interface Readers {
  depth: Record<string, number>;
  /** Each row's descendants; the check also wants each one before its creator. */
  cascade: Record<string, string[]>;
  rollupCreator: Record<string, string | null>;
  usage: Record<string, Projection>;
  sidebar: Record<string, { depth: number; creator: string | null }>;
}

function claimsOfRows(rows: readonly PlanRow[]): Map<string, string | undefined> {
  return new Map(listedRows(rows).map((row) => [row.id, claimOf(row)]));
}

/** What every reader owes for the plan's rows, all from the one tree (law "one tree"). */
function expectedReaders(plan: Plan): Readers {
  const tree = treeOf(claimsOfRows(plan.rows));
  const ids = listedRows(plan.rows).map((row) => row.id);
  const ledgers = new Map(plan.rows.map((row) => [row.id, row.tokens]));
  const rowById = new Map(plan.rows.map((row) => [row.id, row]));
  // The sidebar shows a row under its creator when that creator is shown; without one, a
  // sub-agent (a row with a parent) is hidden and any other row sits at top level.
  const sidebar: Readers["sidebar"] = {};
  const shown = (id: string): boolean => {
    if (id in sidebar) return true;
    const creator = tree.get(id);
    if (creator != null && shown(creator)) {
      sidebar[id] = { depth: sidebar[creator].depth + 1, creator };
      return true;
    }
    if (rowById.get(id)?.parentWorkspaceId != null) return false;
    sidebar[id] = { depth: 0, creator: null };
    return true;
  };
  for (const id of ids) shown(id);
  // A row with an empty id is no row's creator and sits at top level (EMPTY_IDS_DECISION).
  if (plan.rows.some((row) => row.id === "")) sidebar[""] = { depth: 0, creator: null };
  return {
    depth: Object.fromEntries(ids.map((id) => [id, depthIn(tree, id)])),
    cascade: Object.fromEntries(
      ids.map((id) => [id, ids.filter((other) => isBelow(tree, id, other)).sort()])
    ),
    rollupCreator: Object.fromEntries(ids.map((id) => [id, tree.get(id) ?? null])),
    usage: Object.fromEntries(ids.map((id) => [id, projectionOf(tree, ids, id, ledgers)])),
    sidebar,
  };
}

interface Snapshot {
  ledgers: Record<string, number>;
  usage: Record<string, Projection>;
}
interface RemovalStep {
  removed: string;
  /** The rows removal reports as moved, so the sidebar can show them under their new creator. */
  moved: string[];
  /** After the rollup into the creator, before the config write. */
  rolledUp: Snapshot;
  /** After the config write and the session directory's deletion. */
  removedFromConfig: Snapshot;
}

/**
 * The removals, step by step (law "usage reaches the nearest living creator"). Removing W moves
 * W's ledger, which holds its own usage and every earlier removal it received, into W's creator
 * in the current tree, its nearest living creator, or nowhere at top level; and every row that
 * names W now names that creator (or none), so a later removal finds the nearest one again.
 */
function expectedRemovals(plan: Plan): RemovalStep[] {
  const claims = claimsOfRows(plan.rows);
  const ledgers = new Map(plan.rows.map((row) => [row.id, row.tokens]));
  const snapshot = (rolledUp?: string): Snapshot => {
    const tree = treeOf(claims);
    const ids = [...claims.keys()];
    return {
      ledgers: Object.fromEntries(ids.map((id) => [id, ledgers.get(id) ?? 0])),
      usage: Object.fromEntries(
        ids.map((id) => [id, projectionOf(tree, ids, id, ledgers, rolledUp)])
      ),
    };
  };
  return plan.removals.map((removed) => {
    const creator = treeOf(claims).get(removed);
    if (creator != null) {
      ledgers.set(creator, (ledgers.get(creator) ?? 0) + (ledgers.get(removed) ?? 0));
    }
    const rolledUp = snapshot(creator != null ? removed : undefined);
    claims.delete(removed);
    ledgers.delete(removed);
    const claimers = [...claims].filter(([, claim]) => claim === removed).map(([id]) => id);
    for (const id of claimers) claims.set(id, creator);
    // With no creator left, the rows stay where they read: at top level, so none moved.
    const moved = creator != null ? claimers.sort() : [];
    return { removed, moved, rolledUp, removedFromConfig: snapshot() };
  });
}

// ---------------------------------------------------------------------------------------------
// Driver

const MODEL = "anthropic:claude-opus-5-5";
const CREATED_AT = "2026-12-14T00:00:00.000Z";

interface Root {
  dir: string;
  config: Config;
  usage: SessionUsageService;
}

/**
 * Waits for Config's queued writes. A load that finds config.json not in its migrated form queues
 * a persist of its migrations (Config.migrationPersist, as config.test.ts reads it), and the next
 * edit's gate load can queue one more, so this waits until none is queued.
 */
async function settleConfig(config: Config): Promise<void> {
  const queued = () =>
    (config as unknown as { migrationPersist: Promise<void> | null }).migrationPersist;
  await config.editConfig((cfg) => cfg);
  for (let persist = queued(); persist != null; persist = queued()) await persist;
}

/** A temporary root whose config.json holds the plan's rows, each with its own usage recorded. */
async function openRoot(plan: Plan): Promise<Root> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-creator-tree-"));
  const workspaces = plan.rows.map(
    ({ recency: _recency, tokens: _tokens, unreadable: _u, ...row }) => ({
      ...row,
      path: path.join(dir, "src", row.name),
      createdAt: CREATED_AT,
      runtimeConfig: { type: "local" },
    })
  );
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projects: [["/oracle/project", { trusted: true, workspaces }]] })
  );
  const config = new Config(dir);
  await settleConfig(config);
  const usage = new SessionUsageService(config, new HistoryService(config));
  for (const row of plan.rows.filter((planned) => planned.tokens > 0)) {
    await usage.recordUsage(row.id, MODEL, {
      input: { tokens: row.tokens },
      output: { tokens: 0 },
      cached: { tokens: 0 },
      cacheCreate: { tokens: 0 },
      reasoning: { tokens: 0 },
    });
  }
  for (const row of plan.rows.filter((planned) => planned.unreadable)) {
    const sessionDir = path.join(config.sessionsDir, row.id);
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(path.join(sessionDir, "chat.jsonl"), "", { mode: 0o000 });
  }
  return { dir, config, usage };
}

const inputTokensOf = (byModel: Record<string, { input: { tokens: number } }> | undefined) =>
  Object.values(byModel ?? {}).reduce((sum, usage) => sum + usage.input.tokens, 0);

async function projectionFor(root: Root, id: string): Promise<Projection> {
  const { children } = await root.usage.getOpenSubagentUsage(id);
  return Object.fromEntries(
    Object.entries(children).map(([child, subtree]) => [
      child,
      { workspaceCount: subtree.workspaceCount, inputTokens: inputTokensOf(subtree.byModel) },
    ])
  );
}

/** The sidebar's rows in order, each with its depth and the row it sits under. */
async function sidebarOf(root: Root, plan: Plan): Promise<Readers["sidebar"]> {
  return sidebarOfMetadata(await root.config.getAllWorkspaceMetadata(), plan);
}

function sidebarOfMetadata(metadata: FrontendWorkspaceMetadata[], plan: Plan): Readers["sidebar"] {
  const recency = Object.fromEntries(plan.rows.map((row) => [row.id, row.recency]));
  const rows = buildSortedWorkspacesFlat(metadata, recency);
  const depths = computeWorkspaceDepthMap(rows);
  // A row with an empty id lists under "" or under the id that a load gives it; the law does not
  // say which, so any id that no plan row has is read as that row's.
  const planIds = new Set(plan.rows.map((row) => row.id));
  const keyOf = (id: string): string => (planIds.has(id) ? id : "");
  const sidebar: Readers["sidebar"] = {};
  rows.forEach((row, index) => {
    const depth = depths[row.id];
    // The rows are a pre-order walk: a row sits under the nearest earlier row one level up.
    let creator: string | null = null;
    for (let at = index - 1; depth > 0 && creator == null && at >= 0; at--) {
      if (depths[rows[at].id] === depth - 1) creator = keyOf(rows[at].id);
    }
    sidebar[keyOf(row.id)] = { depth, creator };
  });
  return sidebar;
}

/**
 * A reader's result, or the error it threw. The model predicts a result for every config and
 * removal, so a reader that throws differs from it at that checkpoint.
 */
type Outcome<T> = T | { threw: string };
const thrown = (error: unknown) => ({
  threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
});
async function settle<T>(read: () => T | Promise<T>): Promise<Outcome<T>> {
  try {
    return await read();
  } catch (error) {
    return thrown(error);
  }
}
function attempt<T>(read: () => T): Outcome<T> {
  try {
    return read();
  } catch (error) {
    return thrown(error);
  }
}
const threw = (outcome: unknown): outcome is { threw: string } =>
  typeof outcome === "object" && outcome != null && "threw" in outcome;

async function observeReaders(root: Root, plan: Plan, observe: (c: string, v: unknown) => void) {
  const cfg = root.config.loadConfigOrDefault();
  // The readers other than the sidebar are not asked about a row with an empty id.
  const ids = listedRows(plan.rows).map((row) => row.id);
  const eachRow = <T>(read: (id: string) => T) =>
    Object.fromEntries(ids.map((id) => [id, read(id)]));
  observe("sidebar", await settle(() => sidebarOf(root, plan)));
  observe("depth", await settle(() => eachRow((id) => getTaskDepthFromConfig(cfg, id))));
  observe("archive cascade", await settle(() => eachRow((id) => listArchiveCascadeOrder(cfg, id))));
  observe("rollup creator", await settle(() => eachRow((id) => rollupCreatorOf(cfg, id) ?? null)));
  observe(
    "usage",
    await settle(async () => {
      const usage: Record<string, Projection> = {};
      for (const id of ids) usage[id] = await projectionFor(root, id);
      return usage;
    })
  );
}

async function snapshotOf(root: Root, living: readonly string[]): Promise<Snapshot> {
  const snapshot: Snapshot = { ledgers: {}, usage: {} };
  for (const id of living) {
    snapshot.ledgers[id] = inputTokensOf((await root.usage.getSessionUsage(id))?.byModel);
    snapshot.usage[id] = await projectionFor(root, id);
  }
  return snapshot;
}

/**
 * Removal's usage steps in removal's order (workspaceService.ts removeSingleWorkspaceUnlocked).
 * A step that throws is the last one observed: the root's state after it is not removal's.
 */
async function driveRemovals(root: Root, plan: Plan, observe: (c: string, v: unknown) => void) {
  let living = listedRows(plan.rows).map((row) => row.id);
  for (const [step, removed] of plan.removals.entries()) {
    const rolledUp = await settle(async () => {
      const creator = rollupCreatorOf(root.config.loadConfigOrDefault(), removed);
      if (creator != null) {
        const ledger = await root.usage.getSessionUsage(removed);
        await root.usage.rollUpUsageIntoParent(creator, removed, ledger?.byModel ?? {});
      }
      return snapshotOf(root, living);
    });
    observe(`removal ${step}: rolled up`, rolledUp);
    if (threw(rolledUp)) return;
    living = living.filter((id) => id !== removed);
    // A mutant can make removal return something else; the check compares whatever it returned.
    let moved: string[] | undefined;
    const removedFromConfig = await settle(async () => {
      moved = await root.config.removeWorkspace(removed);
      await fs.rm(path.join(root.config.sessionsDir, removed), { recursive: true, force: true });
      return snapshotOf(root, living);
    });
    observe(`removal ${step}: removed from config`, removedFromConfig);
    if (threw(removedFromConfig)) return;
    observe(`removal ${step}: moved`, Array.isArray(moved) ? [...moved].sort() : moved);
  }
}

async function withRoot(plan: Plan, run: (root: Root) => Promise<void>): Promise<void> {
  const root = await openRoot(plan);
  try {
    await run(root);
  } finally {
    // Every write Config queued, a removal's and the migration persists it set off, must land
    // before the root is deleted.
    await settleConfig(root.config);
    await fs.rm(root.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Checks

function observed(observations: readonly Observation[], checkpoint: string): unknown {
  return observations.find((observation) => observation.checkpoint === checkpoint)?.value;
}

/** The cascade's order: each descendant before every row it descends from (deepest first). */
function cascadeOrderBreak(plan: Plan, cascade: Record<string, string[]>): string | undefined {
  const tree = treeOf(claimsOfRows(plan.rows));
  for (const [id, order] of Object.entries(cascade)) {
    for (const [at, member] of order.entries()) {
      const early = order.slice(0, at).find((earlier) => isBelow(tree, earlier, member));
      if (early != null) return `${id}'s cascade archives ${early} before its descendant ${member}`;
    }
  }
  return undefined;
}

function checkReaders(plan: Plan, observations: readonly Observation[], expected: Readers) {
  const cascade = observed(observations, "archive cascade") as
    | Outcome<Record<string, string[]>>
    | undefined;
  // A thrown cascade, or an entry that is not a list, is compared as it is, so it differs from
  // every predicted set; the order is read only once the sets agree.
  const order = cascade == null || threw(cascade) ? undefined : cascade;
  const sortedCascade =
    order == null
      ? cascade
      : Object.fromEntries(
          Object.entries(order).map(([id, ids]) => [id, Array.isArray(ids) ? [...ids].sort() : ids])
        );
  const orderViolation = () => {
    const broken = order == null ? undefined : cascadeOrderBreak(plan, order);
    return broken == null ? undefined : violation("archive cascade", broken, ONE_TREE);
  };
  return (
    differs(
      "sidebar",
      ONE_TREE,
      observed(observations, "sidebar"),
      expected.sidebar,
      "the sidebar nests a row under another creator, or shows or hides another row"
    ) ??
    differs(
      "depth",
      ONE_TREE,
      observed(observations, "depth"),
      expected.depth,
      "a task depth is not the row's creator hops"
    ) ??
    differs(
      "archive cascade",
      ONE_TREE,
      sortedCascade,
      expected.cascade,
      "an archive cascades over other rows than the creator descendants"
    ) ??
    orderViolation() ??
    differs(
      "rollup creator",
      ONE_TREE,
      observed(observations, "rollup creator"),
      expected.rollupCreator,
      "a removal rolls up into another row than the tree creator"
    ) ??
    differs(
      "usage",
      ONE_TREE,
      observed(observations, "usage"),
      expected.usage,
      "a projection counts other ledgers than the subtrees of the direct children"
    ) ??
    pass
  );
}

function checkRemovals(observations: readonly Observation[], expected: RemovalStep[]) {
  for (const [step, owed] of expected.entries()) {
    const verdict =
      differs(
        `removal ${step}: rolled up`,
        REACHES,
        observed(observations, `removal ${step}: rolled up`),
        owed.rolledUp,
        `removing ${owed.removed}: after its rollup, a ledger or projection counts its usage other than once, through its creator`
      ) ??
      differs(
        `removal ${step}: removed from config`,
        REACHES,
        observed(observations, `removal ${step}: removed from config`),
        owed.removedFromConfig,
        `removing ${owed.removed}: afterwards, a ledger or projection does not hold each usage once, at its nearest living creator`
      ) ??
      differs(
        `removal ${step}: moved`,
        REACHES,
        observed(observations, `removal ${step}: moved`),
        owed.moved,
        `removing ${owed.removed}: removal reports other rows as moved than the ones that named it`
      );
    if (verdict) return verdict;
  }
  return pass;
}

// ---------------------------------------------------------------------------------------------
// Reach

const STATES = {
  created: "a created workspace under its creator",
  subAgentOfCreated: "a sub-agent under a created workspace",
  legacy: "a legacy sub-agent named by its parent only",
  gone: "a creator that is gone",
  cycle: "a creator cycle",
  underCycle: "a row under a cycle member",
  self: "a row that names itself",
  apart: "a creator and a parent apart",
  malformed: "a malformed creator beside its parent",
  emptyParent: "an empty parent",
  emptyId: "a row with an empty id",
  hidden: "a sub-agent the sidebar hides",
  underHidden: "a workspace under a hidden sub-agent",
  cycleSplit: "a cycle that a hidden sub-agent breaks in two",
  idleCreator: "a workspace that never ran above one that did",
  idleCreated: "a workspace that never ran below a creator",
  unreadableCreated: "a workspace whose history cannot be read below a creator",
  deep: "three creator hops",
} as const;
const REMOVAL_STATES = {
  movedUp: "a creator removed before a workspace it created",
  movedToTop: "a top-level creator removed while a workspace it created lives",
  movedRemoved: "a moved workspace removed later",
  folded: "a removal whose ledger holds an earlier removal",
  refused: "a removal the sub-agent rule refuses",
  cycleBroken: "a removal that gives a former cycle member a creator",
  keptGone: "a row with a parent keeps its removed creator",
  besideOther: "a creator removed beside a row that names another creator",
} as const;

const isCreatorString = (row: PlanRow) =>
  typeof row.creatorWorkspaceId === "string" && row.creatorWorkspaceId.length > 0;

/** The states the plan's rows enter, read from the plan and the model's tree. */
function readerStates(plan: Plan): string[] {
  const tree = treeOf(claimsOfRows(plan.rows));
  const listed = new Set(plan.rows.map((row) => row.id));
  const rowById = new Map(plan.rows.map((row) => [row.id, row]));
  const sidebar = expectedReaders(plan).sidebar;
  const isCreated = (id: string) => {
    const row = rowById.get(id);
    return row != null && isCreatorString(row) && row.parentWorkspaceId == null && tree.has(id);
  };
  const claims = claimsOfRows(plan.rows);
  const onCycle = (id: string) => {
    const claim = claims.get(id);
    return claim != null && claim !== id && listed.has(claim) && !tree.has(id);
  };
  const holds: Record<string, boolean> = {
    [STATES.created]: plan.rows.some((row) => isCreated(row.id)),
    [STATES.subAgentOfCreated]: plan.rows.some(
      (row) =>
        row.parentWorkspaceId != null &&
        tree.get(row.id) === row.parentWorkspaceId &&
        isCreated(row.parentWorkspaceId)
    ),
    [STATES.legacy]: plan.rows.some(
      (row) => row.creatorWorkspaceId == null && row.parentWorkspaceId != null && tree.has(row.id)
    ),
    [STATES.gone]: plan.rows.some((row) => {
      const claim = claimOf(row);
      return claim != null && !listed.has(claim);
    }),
    [STATES.cycle]: plan.rows.some((row) => onCycle(row.id)),
    [STATES.underCycle]: plan.rows.some((row) => {
      const creator = tree.get(row.id);
      return creator != null && onCycle(creator);
    }),
    [STATES.self]: plan.rows.some((row) => claimOf(row) === row.id),
    [STATES.apart]: plan.rows.some(
      (row) =>
        isCreatorString(row) &&
        row.parentWorkspaceId != null &&
        row.parentWorkspaceId !== row.creatorWorkspaceId &&
        listed.has(row.parentWorkspaceId) &&
        tree.has(row.id)
    ),
    [STATES.malformed]: plan.rows.some(
      (row) =>
        typeof row.creatorWorkspaceId === "number" &&
        row.parentWorkspaceId != null &&
        tree.has(row.id)
    ),
    [STATES.emptyParent]: plan.rows.some((row) => row.parentWorkspaceId === ""),
    [STATES.emptyId]: plan.rows.some((row) => row.id === ""),
    [STATES.hidden]: plan.rows.some((row) => !(row.id in sidebar)),
    [STATES.underHidden]: plan.rows.some(
      (row) => tree.has(row.id) && sidebar[row.id]?.creator === null
    ),
    // Hiding a sub-agent on a cycle leaves the other members as a chain once a reader places the
    // shown rows again; with two shown members, that chain nests one under the other.
    [STATES.cycleSplit]:
      plan.rows.some((row) => onCycle(row.id) && !(row.id in sidebar)) &&
      plan.rows.filter((row) => onCycle(row.id) && row.id in sidebar).length >= 2,
    [STATES.deep]: plan.rows.some((row) => depthIn(tree, row.id) >= 3),
    // The projection reads a creator's ledger and each descendant's; either can be missing.
    [STATES.idleCreator]: plan.rows.some(
      (row) =>
        row.tokens === 0 &&
        plan.rows.some((other) => other.tokens > 0 && isBelow(tree, row.id, other.id))
    ),
    [STATES.idleCreated]: plan.rows.some((row) => row.tokens === 0 && tree.has(row.id)),
    [STATES.unreadableCreated]: plan.rows.some((row) => row.unreadable && tree.has(row.id)),
  };
  return Object.keys(holds).filter((state) => holds[state]);
}

/** The states the plan's removals enter, from the same walk the model takes. */
function removalStates(plan: Plan): string[] {
  const rowById = new Map(plan.rows.map((row) => [row.id, row]));
  const claims = claimsOfRows(plan.rows);
  const ledgers = new Map(plan.rows.map((row) => [row.id, row.tokens]));
  const moved = new Set<string>();
  const holds = new Set<string>();
  if (plan.refused > 0) holds.add(REMOVAL_STATES.refused);
  for (const removed of plan.removals) {
    const before = treeOf(claims);
    const creator = before.get(removed);
    const claimers = [...claims].filter(([, claim]) => claim === removed).map(([id]) => id);
    if (moved.has(removed) && creator != null) holds.add(REMOVAL_STATES.movedRemoved);
    const ledger = ledgers.get(removed) ?? 0;
    if (creator != null && ledger > (rowById.get(removed)?.tokens ?? 0)) {
      holds.add(REMOVAL_STATES.folded);
    }
    if (claimers.length > 0) {
      holds.add(creator != null ? REMOVAL_STATES.movedUp : REMOVAL_STATES.movedToTop);
    }
    if (creator == null && claimers.some((id) => rowById.get(id)?.parentWorkspaceId != null)) {
      holds.add(REMOVAL_STATES.keptGone);
    }
    const namesAnother = ([id, claim]: [string, string | undefined]) =>
      id !== removed && claim != null && claim !== removed && claims.has(claim);
    if (creator != null && [...claims].some(namesAnother)) holds.add(REMOVAL_STATES.besideOther);
    if (creator != null) ledgers.set(creator, (ledgers.get(creator) ?? 0) + ledger);
    claims.delete(removed);
    ledgers.delete(removed);
    for (const id of claimers) {
      claims.set(id, creator);
      moved.add(id);
    }
    const after = treeOf(claims);
    if ([...after.keys()].some((id) => !before.has(id) && !claimers.includes(id))) {
      holds.add(REMOVAL_STATES.cycleBroken);
    }
  }
  return [...holds];
}

// ---------------------------------------------------------------------------------------------
// Constructed histories and calibrations

const GONE = MAX_ROWS;
const row = (
  kind: RowKind,
  creator = GONE,
  parent = GONE,
  session: Session = "ran",
  flaw: Flaw = "number creator"
): RowHistory => ({
  kind,
  creator,
  parent,
  flaw,
  recency: 0,
  session,
});
const flawed = (flaw: Flaw): RowHistory => row("malformed", GONE, GONE, "ran", flaw);
/** The rows first, then the generated ones, which cannot change the rows' own links. */
const withRows = (base: History, rows: RowHistory[]): History => ({
  rows: [...rows, ...base.rows].slice(0, MAX_ROWS),
  removals: base.removals,
});
/**
 * The rows and removals first. The generated rows become user-made rows, so none names a
 * constructed row as its parent and refuses a constructed removal; the generated removals follow.
 */
const withRemovals = (base: History, rows: RowHistory[], removals: number[]): History => ({
  rows: [...rows, ...base.rows.map((generated) => ({ ...generated, kind: "user" as const }))].slice(
    0,
    MAX_ROWS
  ),
  removals: [...removals, ...base.removals].slice(0, MAX_ROWS),
});

const READER_CONSTRUCTED = [
  {
    name: "a created workspace under its creator",
    enters: [STATES.created],
    build: (base: History): History => withRows(base, [row("user"), row("created", 0)]),
  },
  {
    name: "a sub-agent of a created workspace",
    enters: [STATES.created, STATES.subAgentOfCreated],
    build: (base: History): History =>
      withRows(base, [row("user"), row("created", 0), row("sub-agent", 1)]),
  },
  {
    name: "a legacy sub-agent",
    enters: [STATES.legacy],
    build: (base: History): History => withRows(base, [row("user"), row("legacy sub-agent", 0)]),
  },
  {
    name: "a gone creator",
    enters: [STATES.gone],
    build: (base: History): History => withRows(base, [row("created", GONE)]),
  },
  {
    name: "a cycle with a row under it",
    enters: [STATES.cycle, STATES.underCycle],
    build: (base: History): History =>
      withRows(base, [row("created", 1), row("created", 0), row("created", 0)]),
  },
  {
    name: "a row that names itself",
    enters: [STATES.self],
    build: (base: History): History => withRows(base, [row("created", 0)]),
  },
  {
    name: "a creator and a parent apart",
    enters: [STATES.apart],
    build: (base: History): History =>
      withRows(base, [row("user"), row("user"), row("apart", 0, 1)]),
  },
  {
    name: "a malformed creator beside its parent",
    enters: [STATES.malformed],
    build: (base: History): History => withRows(base, [row("user"), row("malformed", GONE, 0)]),
  },
  {
    // An empty parent must not name the row whose id is empty: the sidebar hides the row with the
    // empty parent, as a sub-agent without a shown creator, and the other row sits at top level.
    name: "an empty parent beside an empty id",
    enters: [STATES.emptyId, STATES.emptyParent, STATES.hidden],
    build: (base: History): History =>
      withRows(base, [flawed("empty id"), flawed("empty parent"), row("created", 1)]),
  },
  {
    name: "a workspace under a hidden sub-agent",
    enters: [STATES.gone, STATES.hidden, STATES.underHidden],
    build: (base: History): History => withRows(base, [row("sub-agent", GONE), row("created", 0)]),
  },
  {
    name: "a cycle that a hidden sub-agent breaks in two",
    enters: [STATES.cycle, STATES.hidden, STATES.cycleSplit],
    build: (base: History): History =>
      withRows(base, [row("created", 1), row("created", 2), row("apart", 0, 3), row("user")]),
  },
  {
    // Row 0 and row 2 never ran: the projection meets a missing ledger above and below row 1.
    name: "workspaces that never ran in a tree",
    enters: [STATES.created, STATES.idleCreator, STATES.idleCreated],
    build: (base: History): History =>
      withRows(base, [
        row("user", GONE, GONE, "idle"),
        row("created", 0),
        row("created", 1, GONE, "idle"),
      ]),
  },
  {
    // Row 1's history cannot be read: the projection leaves it out and still counts row 2.
    name: "a workspace whose history cannot be read beside one that ran",
    enters: [STATES.created, STATES.unreadableCreated],
    build: (base: History): History =>
      withRows(base, [row("user"), row("created", 0, GONE, "unreadable"), row("created", 0)]),
  },
  {
    name: "three creator hops",
    enters: [STATES.created, STATES.subAgentOfCreated, STATES.deep],
    build: (base: History): History =>
      withRows(base, [row("user"), row("created", 0), row("sub-agent", 1), row("created", 2)]),
  },
];

const REMOVAL_CONSTRUCTED = [
  {
    name: "a creator removed first",
    enters: [REMOVAL_STATES.movedUp, REMOVAL_STATES.movedRemoved],
    build: (base: History): History =>
      withRemovals(base, [row("user"), row("created", 0), row("created", 1)], [1, 2]),
  },
  {
    name: "a chain removed leaf first",
    enters: [REMOVAL_STATES.folded],
    build: (base: History): History =>
      withRemovals(base, [row("user"), row("created", 0), row("sub-agent", 1)], [2, 1]),
  },
  {
    name: "a top-level creator removed",
    enters: [REMOVAL_STATES.movedToTop],
    build: (base: History): History => withRemovals(base, [row("user"), row("created", 0)], [0, 1]),
  },
  {
    name: "a removal the sub-agent rule refuses",
    enters: [REMOVAL_STATES.refused],
    build: (base: History): History =>
      withRemovals(base, [row("user"), row("sub-agent", 0)], [0, 1, 0]),
  },
  {
    name: "a cycle broken by a removal",
    enters: [REMOVAL_STATES.cycleBroken],
    build: (base: History): History =>
      withRemovals(base, [row("created", 2), row("created", 0), row("created", 1)], [0, 1]),
  },
  {
    // Row 4 names row 3, a creator in another tree: removing row 1 must leave both in place.
    name: "a middle creator removed beside another tree",
    enters: [REMOVAL_STATES.movedUp, REMOVAL_STATES.besideOther],
    build: (base: History): History =>
      withRemovals(
        base,
        [row("user"), row("created", 0), row("created", 1), row("user"), row("created", 3)],
        [1]
      ),
  },
  {
    name: "a row with a parent outlives its creator",
    enters: [REMOVAL_STATES.movedToTop, REMOVAL_STATES.keptGone],
    build: (base: History): History =>
      withRemovals(base, [row("user"), row("user"), row("apart", 0, 1)], [0, 2]),
  },
];

const replaced = (
  trace: readonly Observation[],
  checkpoint: string,
  change: (value: unknown) => unknown
): Observation[] =>
  trace.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: change(observation.value) }
      : observation
  );
const CREATOR = idOf(0);
const CREATED = idOf(1);

oracleProperty({
  id: "creator-tree-one-tree",
  owns: [
    "src/common/utils/creatorTree.ts#buildCreatorTree",
    "src/common/utils/creatorTree.ts#creatorDepthOf",
    "src/common/utils/creatorTree.ts#listCreatorDescendants",
    "src/node/services/taskUtils.ts#buildConfigCreatorTree",
    "src/node/services/taskUtils.ts#getTaskDepthFromConfig",
    "src/node/services/taskUtils.ts#listArchiveCascadeOrder",
    "src/node/services/taskUtils.ts#rollupCreatorOf",
    "src/browser/utils/ui/workspaceFiltering.ts#computeWorkspaceDepthMap",
    "src/browser/utils/ui/workspaceFiltering.ts#placeInCreatorTree",
    "src/browser/utils/ui/workspaceFiltering.ts#asTopLevelRow",
    "src/node/services/sessionUsageService.ts#getOpenDescendantModelUsage",
  ],
  law: {
    statement: ONE_TREE_STATEMENT,
    authority: `${DECISION}. ${EMPTY_IDS_DECISION}. ${TREE_RULES}. The archive cascades deepest first (workspaceService.ts archiveWithDescendants, #4477).`,
    limits: `One project key, no repeated id and no side chat. Sibling order in the sidebar is not judged. The cascade's active check and the archive itself are not driven; only the order it walks. ${EMPTY_ID_LIMIT}`,
  },
  histories: {
    arbitrary: historyArb,
    runs: 30,
    fixedSeeds: [1],
    bases: 2,
    states: Object.values(STATES),
    constructed: READER_CONSTRUCTED,
  },
  resolve,
  reached: (plan) => readerStates(plan),
  model: (plan) => expectedReaders(plan),
  driver: (plan, observe) => withRoot(plan, (root) => observeReaders(root, plan, observe)),
  check: checkReaders,
  timeout: 300_000,
  calibrations: [
    {
      name: "a depth that walks only the parent link",
      law: ONE_TREE,
      history: { constructed: "a created workspace under its creator" },
      corrupt: (trace) =>
        replaced(trace, "depth", (value) => ({ ...(value as object), [CREATED]: 0 })),
    },
    {
      name: "a cascade that leaves out a created workspace",
      law: ONE_TREE,
      history: { constructed: "a created workspace under its creator" },
      corrupt: (trace) =>
        replaced(trace, "archive cascade", (value) => ({ ...(value as object), [CREATOR]: [] })),
    },
    {
      name: "a cascade that archives a creator before its workspaces",
      law: ONE_TREE,
      difference: "before its descendant",
      history: { constructed: "three creator hops" },
      corrupt: (trace) =>
        replaced(trace, "archive cascade", (value) =>
          Object.fromEntries(
            Object.entries(value as Record<string, string[]>).map(([id, order]) => [
              id,
              [...order].reverse(),
            ])
          )
        ),
    },
    {
      name: "a projection without the created workspace",
      law: ONE_TREE,
      history: { constructed: "a created workspace under its creator" },
      corrupt: (trace) =>
        replaced(trace, "usage", (value) => ({ ...(value as object), [CREATOR]: {} })),
    },
    {
      name: "a rollup into the parent link only",
      law: ONE_TREE,
      history: { constructed: "a created workspace under its creator" },
      corrupt: (trace) =>
        replaced(trace, "rollup creator", (value) => ({ ...(value as object), [CREATED]: null })),
    },
    {
      name: "a depth reader that throws",
      law: ONE_TREE,
      history: { constructed: "a created workspace under its creator" },
      corrupt: (trace) =>
        replaced(trace, "depth", () => ({ threw: "TypeError: claims is undefined" })),
    },
    {
      name: "a sidebar that nests an empty parent under the row with an empty id",
      law: ONE_TREE,
      history: { constructed: "an empty parent beside an empty id" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATED]: { depth: 1, creator: "" },
        })),
    },
    {
      name: "a sidebar that nests a cycle member",
      law: ONE_TREE,
      history: { constructed: "a cycle with a row under it" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATOR]: { depth: 1, creator: CREATED },
        })),
    },
    {
      // The depth map placed the shown rows again, without the hidden member (#8687's sidebar).
      name: "a sidebar that reads a cycle without its hidden member as a chain",
      law: ONE_TREE,
      history: { constructed: "a cycle that a hidden sub-agent breaks in two" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATOR]: { depth: 1, creator: CREATED },
        })),
    },
  ],
});

oracleProperty({
  id: "creator-tree-usage-reaches-the-nearest-living-creator",
  owns: [
    "src/common/utils/creatorTree.ts#buildCreatorTree",
    "src/common/utils/creatorTree.ts#listCreatorDescendants",
    "src/node/services/taskUtils.ts#buildConfigCreatorTree",
    "src/node/services/taskUtils.ts#rollupCreatorOf",
    "src/node/services/sessionUsageService.ts#getOpenDescendantModelUsage",
    "src/node/config/creatorWorkspaceIds.ts#relinkCreatedWorkspaces",
  ],
  law: {
    statement:
      "For every removal order, each workspace's usage reaches its nearest living creator exactly once: removing a workspace moves its ledger (its own usage and every removal it received) into its creator in the tree, its nearest creator still there, or nowhere when it has none, and every row that named it then nests under that creator, which removal reports as moved; between the rollup and the config write, every projection counts the removed workspace's usage once, through that creator.",
    authority: `${DECISION}. ${EMPTY_IDS_DECISION}. ${TREE_RULES}. Removal folds usage into the creator once per child (sessionUsageService.ts rollUpUsageIntoParent's rolledUpFrom ledger); removal refuses a workspace with sub-agents (workspaceService.ts DESCENDANT_WORKSPACE_REMOVE_ERROR).`,
    limits: `Removals that the sub-agent rule refuses are skipped, not driven. The steps run in removal's order without WorkspaceService.remove; timing rollup is not observed. One project key, no repeated id, and no workspace whose history cannot be read (removal reads the removed ledger). ${EMPTY_ID_LIMIT}`,
  },
  histories: {
    arbitrary: removalHistoryArb,
    runs: 30,
    fixedSeeds: [1],
    bases: 2,
    states: Object.values(REMOVAL_STATES),
    constructed: REMOVAL_CONSTRUCTED,
  },
  resolve,
  reached: (plan) => removalStates(plan),
  model: (plan) => expectedRemovals(plan),
  driver: (plan, observe) => withRoot(plan, (root) => driveRemovals(root, plan, observe)),
  check: (_plan, observations, expected) => checkRemovals(observations, expected),
  timeout: 300_000,
  calibrations: [
    {
      name: "a created workspace's removal that rolls up only into a parent",
      law: REACHES,
      history: { constructed: "a creator removed first" },
      corrupt: (trace) =>
        replaced(trace, "removal 0: rolled up", (value) => {
          const snapshot = value as Snapshot;
          return { ...snapshot, ledgers: { ...snapshot.ledgers, [CREATOR]: 1 } };
        }),
    },
    {
      name: "a removal that does not move the workspaces its row created",
      law: REACHES,
      history: { constructed: "a creator removed first" },
      corrupt: (trace) =>
        replaced(trace, "removal 1: removed from config", (value) => {
          const snapshot = value as Snapshot;
          return { ...snapshot, ledgers: { ...snapshot.ledgers, [CREATOR]: 1 + 2 } };
        }),
    },
    {
      name: "a projection that counts a rolled-up workspace twice",
      law: REACHES,
      history: { constructed: "a chain removed leaf first" },
      corrupt: (trace) =>
        replaced(trace, "removal 0: rolled up", (value) => {
          const snapshot = value as Snapshot;
          const subtree = snapshot.usage[CREATOR][CREATED];
          return {
            ...snapshot,
            usage: {
              ...snapshot.usage,
              [CREATOR]: {
                [CREATED]: { workspaceCount: 2, inputTokens: subtree.inputTokens + 4 },
              },
            },
          };
        }),
    },
    {
      name: "a removal that reports a row of another tree as moved",
      law: REACHES,
      history: { constructed: "a middle creator removed beside another tree" },
      corrupt: (trace) =>
        replaced(trace, "removal 0: moved", (value) => [...(value as string[]), idOf(4)].sort()),
    },
    {
      name: "a removal whose config write throws",
      law: REACHES,
      history: { constructed: "a creator removed first" },
      corrupt: (trace) =>
        replaced(trace, "removal 0: removed from config", () => ({
          threw: "Error: the config write failed",
        })),
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// The sidebar alone, in memory

/**
 * The Config-backed property reads and writes config.json, and a test that held I/O open is no
 * test the work bound judges. The sidebar's shortcuts (its placement and depth memos, the cycle
 * walk) change no result, only work, so this property reads the sidebar alone, on metadata built
 * in memory in the form a server lists it. A legacy sub-agent names only its parent, as a server
 * from before #8687 lists every sub-agent (the VS Code dock reads this tree from any server
 * version). A malformed creator never reaches metadata, since a load drops it (metadataOf leaves
 * a number out). An empty parent does (a load keeps it as a child marker), and so does an empty
 * id from a server before #8705, whose load did not give that row its generated id.
 */
const LISTED_KINDS = [
  "user",
  "created",
  "sub-agent",
  "legacy sub-agent",
  "apart",
  "malformed",
] as const satisfies readonly RowKind[];
const listedHistoryArb: fc.Arbitrary<History> = fc.record({
  rows: fc.array(
    fc.record({
      kind: fc.constantFrom(...LISTED_KINDS),
      creator: fc.nat({ max: MAX_ROWS }),
      parent: fc.nat({ max: MAX_ROWS }),
      flaw: fc.constantFrom(...FLAWS),
      recency: fc.nat({ max: 40 }),
      session: fc.constant("ran" as const),
    }),
    { minLength: 1, maxLength: MAX_ROWS }
  ),
  removals: fc.constant([]),
});
const LOAD_ONLY_STATES: readonly string[] = [
  STATES.malformed,
  STATES.unreadableCreated,
  STATES.idleCreator,
  STATES.idleCreated,
];
const SIDEBAR_STATES: readonly string[] = Object.values(STATES).filter(
  (state) => !LOAD_ONLY_STATES.includes(state)
);
const SIDEBAR_CONSTRUCTED = READER_CONSTRUCTED.filter((history) =>
  history.enters.every((state) => SIDEBAR_STATES.includes(state))
);

/** The metadata Config lists for the plan's rows: each with its own creator and parent links. */
function metadataOf(plan: Plan): FrontendWorkspaceMetadata[] {
  return plan.rows.map((row) => ({
    id: row.id,
    name: row.name,
    projectName: "project",
    projectPath: "/oracle/project",
    namedWorkspacePath: path.join("/oracle/src", row.name),
    createdAt: CREATED_AT,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    ...(typeof row.creatorWorkspaceId === "string"
      ? { creatorWorkspaceId: row.creatorWorkspaceId }
      : {}),
    ...(row.parentWorkspaceId != null ? { parentWorkspaceId: row.parentWorkspaceId } : {}),
  }));
}

oracleProperty({
  id: "creator-tree-one-tree-in-the-sidebar",
  owns: [
    "src/common/utils/creatorTree.ts#buildCreatorTree",
    "src/browser/utils/ui/workspaceFiltering.ts#computeWorkspaceDepthMap",
    "src/browser/utils/ui/workspaceFiltering.ts#placeInCreatorTree",
    "src/browser/utils/ui/workspaceFiltering.ts#asTopLevelRow",
  ],
  law: {
    statement: ONE_TREE_STATEMENT,
    authority: `${DECISION}. ${EMPTY_IDS_DECISION}. ${TREE_RULES}.`,
    limits:
      "The sidebar alone, on metadata built in memory in the form a server lists it, so its shortcuts are judged by the work bound: legacy sub-agents as a server from before #8687 lists them, no malformed creator (a load drops it), one project key, no repeated id and no side chat. Sibling order in the sidebar is not judged.",
  },
  // Every shortcut in the sidebar keeps its saving: a change that only adds work is rejected.
  work: { ratio: 1 },
  histories: {
    arbitrary: listedHistoryArb,
    runs: 100,
    fixedSeeds: [1],
    bases: 2,
    states: SIDEBAR_STATES,
    constructed: SIDEBAR_CONSTRUCTED,
  },
  resolve,
  reached: (plan) => readerStates(plan).filter((state) => SIDEBAR_STATES.includes(state)),
  model: (plan) => expectedReaders(plan).sidebar,
  driver: (plan, observe) => {
    observe(
      "sidebar",
      attempt(() => sidebarOfMetadata(metadataOf(plan), plan))
    );
  },
  check: (_plan, observations, expected) =>
    differs(
      "sidebar",
      ONE_TREE,
      observed(observations, "sidebar"),
      expected,
      "the sidebar nests a row under another creator, or shows or hides another row"
    ) ?? pass,
  calibrations: [
    {
      name: "a sidebar that reads a cycle without its hidden member as a chain",
      law: ONE_TREE,
      history: { constructed: "a cycle that a hidden sub-agent breaks in two" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATOR]: { depth: 1, creator: CREATED },
        })),
    },
    {
      name: "a sidebar that nests an empty parent under the row with an empty id",
      law: ONE_TREE,
      history: { constructed: "an empty parent beside an empty id" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATED]: { depth: 1, creator: "" },
        })),
    },
    {
      name: "a sidebar that shows a sub-agent without a shown creator",
      law: ONE_TREE,
      history: { constructed: "a workspace under a hidden sub-agent" },
      corrupt: (trace) =>
        replaced(trace, "sidebar", (value) => ({
          ...(value as object),
          [CREATOR]: { depth: 0, creator: null },
        })),
    },
  ],
});
