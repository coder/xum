#!/usr/bin/env bun
/**
 * Prints what the work on one PR cost, for the attribution footer (pull-requests skill).
 * $XUM_COSTS_USD cannot answer that: it is the session's lifetime total, read when the turn
 * starts, so in a long chat it bills every earlier PR again.
 *
 * Usage: bun scripts/pr_cost.ts [<work>]
 *   <work>  Comma-separated spans `[<workspace ID>@]<start>[..<end>]`. A time is ISO 8601 with a
 *           zone, or `now`. The workspace defaults to this one, the end to now. Without <work>:
 *           one span since the current branch was created.
 *
 * Prints `costs=<USD>` and `work=<spans>`. The footer stores both, so an update recomputes the cost
 * from the spans, also after a context reset or in another chat. A turn counts in full when it
 * overlaps a span, with the turns of the workspace's sub-agents. Exits 1 when the cost is unknown.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

interface Span {
  workspaceId: string;
  startMs: number;
  endMs: number;
}

interface RunningTurn {
  key: string;
  workspaceId: string;
  parentId?: string;
  startMs: number;
  endMs: number;
  cost: number;
}

interface WorkspaceCost {
  workspace_id: string;
  cost: number;
}

const SPAN = /^(?:([\w-]+)@)?(.+?)(?:\.\.(.+))?$/;
// Date.parse reads a time without a zone as local time.
const ZONED_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;

function parseTime(text: string, nowMs: number): number {
  if (text === "now") return nowMs;
  const ms = ZONED_TIME.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(ms)) throw new Error(`"${text}" is not an ISO 8601 time with a zone`);
  return ms;
}

export function parseWork(work: string, defaultWorkspaceId: string, nowMs: number): Span[] {
  return work.split(",").map((text) => {
    const [, workspaceId = defaultWorkspaceId, start = "", end = "now"] =
      SPAN.exec(text.trim()) ?? [];
    const span = { workspaceId, startMs: parseTime(start, nowMs), endMs: parseTime(end, nowMs) };
    if (span.endMs < span.startMs) throw new Error(`"${text}" ends before it starts`);
    return span;
  });
}

export function formatWork(spans: readonly Span[]): string {
  const time = (ms: number) => new Date(ms).toISOString();
  return spans
    .map((span) => `${span.workspaceId}@${time(span.startMs)}..${time(span.endMs)}`)
    .join(",");
}

/**
 * One row per workspace with turns in the spans: the finished ones from the analytics events,
 * whose timestamp is their start, and the running ones, which have no event yet. What a turn's
 * tools and refused attempts cost is in events of their own with the turn's response_index.
 */
export function buildCostSql(spans: readonly Span[], running: readonly RunningTurn[]): string {
  const values = spans.map((s) => `('${s.workspaceId}', ${s.startMs}, ${s.endMs})`).join(", ");
  const id = (value: string | undefined) => (value === undefined ? "NULL" : `'${value}'`);
  const unfinished = running.map(
    (turn) =>
      ` UNION ALL SELECT ${id(turn.workspaceId)}, ${id(turn.parentId)}, ${turn.startMs}, ${turn.endMs - turn.startMs}, ${turn.cost}, NULL`
  );
  return `
    WITH RECURSIVE spans(root, start_ms, end_ms) AS (VALUES ${values}),
    turns(workspace_id, parent_workspace_id, timestamp, duration_ms, total_cost_usd, response_index) AS (
      SELECT workspace_id, parent_workspace_id, timestamp, duration_ms, total_cost_usd, response_index
      FROM events
      ${unfinished.join("")}
    ),
    tree(root, id) AS (
      SELECT root, root FROM spans
      UNION
      SELECT tree.root, turns.workspace_id
      FROM turns JOIN tree ON turns.parent_workspace_id = tree.id
    ),
    hits AS (
      SELECT turns.workspace_id, turns.response_index, turns.total_cost_usd
      FROM turns
      WHERE EXISTS (
        SELECT 1 FROM tree JOIN spans ON spans.root = tree.root
        WHERE tree.id = turns.workspace_id
          AND turns.timestamp <= spans.end_ms
          AND turns.timestamp + coalesce(turns.duration_ms, 0) >= spans.start_ms
      )
    ),
    counted AS (
      SELECT workspace_id, total_cost_usd FROM hits WHERE response_index IS NULL
      UNION ALL
      SELECT workspace_id, total_cost_usd FROM events
      WHERE (workspace_id, response_index) IN (SELECT workspace_id, response_index FROM hits)
    )
    SELECT workspace_id, sum(total_cost_usd) AS cost
    FROM counted
    GROUP BY workspace_id`;
}

export function totalCost(spans: readonly Span[], costs: readonly WorkspaceCost[]): number {
  for (const { workspaceId } of spans) {
    // A removed workspace, or one from another machine: a sum without it would look complete.
    if (!costs.some((row) => row.workspace_id === workspaceId)) {
      throw new Error(`no usage recorded for workspace ${workspaceId} in the given time`);
    }
  }
  return costs.reduce((sum, row) => sum + row.cost, 0);
}

const WORKSPACE_ID = /^[\w-]+$/;

/** The parent of each sub-agent: one that has not finished a turn yet is in no event. */
function readParents(xumRoot: string): Map<string, string> {
  const config = JSON.parse(readFileSync(path.join(xumRoot, "config.json"), "utf8")) as {
    projects?: Array<[string, { workspaces?: Array<{ id?: string; parentWorkspaceId?: string }> }]>;
  };
  const workspaces = (config.projects ?? []).flatMap(([, project]) => project.workspaces ?? []);
  return new Map(
    workspaces.flatMap(({ id, parentWorkspaceId: parent }) =>
      id && parent && WORKSPACE_ID.test(parent) ? [[id, parent] as const] : []
    )
  );
}

function readRunningTurn(filePath: string, nowMs: number): { startMs: number; cost: number } {
  const { messageId, usage } = JSON.parse(readFileSync(filePath, "utf8")) as {
    messageId?: string;
    usage: Record<string, { cost_usd?: number } | undefined>;
  };
  const parts = ["input", "cached", "cacheCreate", "output", "reasoning"];
  const cost = parts.reduce((sum, part) => sum + (usage[part]?.cost_usd ?? 0), 0);
  // The message ID holds the time the turn started.
  const startMs = Number(/^assistant-(\d{13})-/.exec(messageId ?? "")?.[1] ?? nowMs);
  return { startMs: Math.min(startMs, nowMs), cost };
}

/**
 * The turns of all workspaces that run now. They reach the analytics events only when they end;
 * until then Xum keeps what each finished step cost in the session directory.
 */
export function readRunningTurns(
  xumRoot: string,
  workspaceId: string,
  nowMs: number
): RunningTurn[] {
  const parents = readParents(xumRoot);
  const sessions = path.join(xumRoot, "sessions");
  const recorded = readdirSync(sessions).flatMap((id) => {
    const dir = path.join(sessions, id, "session-usage.in-flight");
    if (!WORKSPACE_ID.test(id) || !existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({
        key: `${id}/${name}`,
        workspaceId: id,
        parentId: parents.get(id),
        endMs: nowMs,
        ...readRunningTurn(path.join(dir, name), nowMs),
      }));
  });
  // This script runs in a turn, whose first step has recorded nothing yet: $0 so far, not unknown.
  return [...recorded, { key: "this turn", workspaceId, startMs: nowMs, endMs: nowMs, cost: 0 }];
}

/**
 * A turn that ends between the two reads would count as running and as finished, so they are
 * repeated until the same turns run before and after the query.
 */
export function consistentCosts(
  readRunning: () => RunningTurn[],
  query: (running: RunningTurn[]) => WorkspaceCost[]
): WorkspaceCost[] {
  const keys = (turns: RunningTurn[]) => turns.map((turn) => turn.key).join();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const running = readRunning();
    const costs = query(running);
    if (keys(readRunning()) === keys(running)) return costs;
  }
  throw new Error("turns kept starting and ending while their cost was read; try again");
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function branchCreatedAt(): string {
  const branch = run("git", ["branch", "--show-current"]).trim();
  if (!branch) throw new Error("no current branch; pass the time the work started");
  const oldest = run("git", ["log", "-g", "--date=unix", "--format=%gd %gs", branch, "--"])
    .trim()
    .split("\n")
    .at(-1);
  // Git expires old reflog entries, so the oldest one left can be later than the creation.
  const seconds = /@\{(\d+)\} branch: Created/.exec(oldest ?? "")?.[1];
  if (!seconds) throw new Error(`no creation time for ${branch}; pass the time the work started`);
  return new Date(Number(seconds) * 1000).toISOString();
}

function main(): void {
  const workspaceId = process.env.XUM_WORKSPACE_ID;
  if (!workspaceId) throw new Error("XUM_WORKSPACE_ID is not set");
  const nowMs = Date.now();
  const spans = parseWork(process.argv[2] ?? branchCreatedAt(), workspaceId, nowMs);
  const scratchDir = process.env.XUM_SCRATCH_DIR;
  if (!scratchDir) throw new Error("XUM_SCRATCH_DIR is not set");
  // <Xum root>/sessions/<workspace ID>/scratch
  const xumRoot = path.resolve(scratchDir, "../../..");
  const costs = consistentCosts(
    () => readRunningTurns(xumRoot, workspaceId, nowMs),
    (running) => {
      const sql = buildCostSql(spans, running);
      const reply = run("xum", ["api", "analytics", "execute-raw-query", "--sql", sql]);
      return (JSON.parse(reply) as { rows: WorkspaceCost[] }).rows;
    }
  );
  console.log(`costs=${totalCost(spans, costs).toFixed(2)}\nwork=${formatWork(spans)}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`PR cost unknown: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
