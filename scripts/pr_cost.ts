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

/** One row per workspace with finished turns in the spans. An event's timestamp is its start. */
export function buildCostSql(spans: readonly Span[]): string {
  const values = spans.map((s) => `('${s.workspaceId}', ${s.startMs}, ${s.endMs})`).join(", ");
  return `
    WITH RECURSIVE spans(root, start_ms, end_ms) AS (VALUES ${values}),
    tree(root, id) AS (
      SELECT root, root FROM spans
      UNION
      SELECT tree.root, events.workspace_id
      FROM events JOIN tree ON events.parent_workspace_id = tree.id
    )
    SELECT events.workspace_id, sum(events.total_cost_usd) AS cost
    FROM events
    WHERE EXISTS (
      SELECT 1 FROM tree JOIN spans ON spans.root = tree.root
      WHERE tree.id = events.workspace_id
        AND events.timestamp <= spans.end_ms
        AND events.timestamp + coalesce(events.duration_ms, 0) >= spans.start_ms
    )
    GROUP BY events.workspace_id`;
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

/**
 * The running turn reaches the analytics events only when it ends; until then Xum keeps it here.
 * In its first step nothing is recorded yet: that is $0 so far, not an unknown cost.
 */
export function runningTurnCost(workspaceId: string, sessionDir: string): WorkspaceCost {
  const dir = path.join(sessionDir, "session-usage.in-flight");
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  const parts = ["input", "cached", "cacheCreate", "output", "reasoning"];
  const cost = files.reduce((total, name) => {
    const { usage } = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as {
      usage: Record<string, { cost_usd?: number } | undefined>;
    };
    return parts.reduce((sum, part) => sum + (usage[part]?.cost_usd ?? 0), total);
  }, 0);
  return { workspace_id: workspaceId, cost };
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
  const query = ["api", "analytics", "execute-raw-query", "--sql", buildCostSql(spans)];
  const { rows } = JSON.parse(run("xum", query)) as { rows: WorkspaceCost[] };
  const isOpen = spans.some((span) => span.workspaceId === workspaceId && span.endMs === nowMs);
  const scratchDir = process.env.XUM_SCRATCH_DIR;
  const costs =
    isOpen && scratchDir ? [...rows, runningTurnCost(workspaceId, path.dirname(scratchDir))] : rows;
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
