import type { IndexedPartKind } from "./projection";
import type { SqlRow, SqlValue } from "./sqliteDriver";

/** Read access to the index tables; HistoryIndexStore.query. */
export interface IndexReader {
  query(sql: string, params: readonly SqlValue[]): SqlRow[];
}

// FTS5 snippet(): marks around each matched token and the window size in tokens.
export const SNIPPET_OPEN = "«";
export const SNIPPET_CLOSE = "»";
export const SNIPPET_TOKENS = 32;

// SQLite hands back text, numbers or null for these columns.
const str = (value: unknown): string | null => {
  if (typeof value === "string") return value;
  return typeof value === "number" || typeof value === "bigint" ? String(value) : null;
};
const num = (value: unknown): number | null => (value == null ? null : Number(value));

/** `alias.column op ?` conditions for the filters that are set, with their parameters. */
function filters(
  column: (name: string) => string,
  entries: Array<[name: string, op: string, value: SqlValue | undefined]>
): { sql: string; params: SqlValue[] } {
  const set = entries.filter(([, , value]) => value != null);
  return {
    sql: set.map(([name, op]) => ` AND ${column(name)} ${op} ?`).join(""),
    params: set.map(([, , value]) => value as SqlValue),
  };
}

export interface SearchParams {
  /** An FTS5 MATCH expression (toFtsMatchQuery). */
  match: string;
  /** Asked when `match` finds nothing: the same terms ORed (toFtsAnyTermQuery). */
  anyMatch?: string | null;
  /** The tool's `match` input: "any" asks `anyMatch` at once, without `match` first. */
  matchMode?: "all" | "any" | null;
  workspaceIds: readonly string[];
  role?: string | null;
  toolName?: string | null;
  humanOnly?: boolean | null;
  sinceMs?: number | null;
  untilMs?: number | null;
  limit: number;
}

export interface SearchHit {
  workspaceId: string;
  title: string | null;
  seq: number;
  part: number;
  ts: number | null;
  role: string;
  kind: IndexedPartKind;
  toolName: string | null;
  snippet: string;
}

/**
 * Best bm25 matches of `match` first, or of `anyMatch` when `match` finds nothing or
 * `matchMode` is "any"; `match` in the result says which one answered.
 */
export function searchIndex(
  reader: IndexReader,
  params: SearchParams
): { hits: SearchHit[]; hasMore: boolean; match: "all" | "any" } {
  const { anyMatch } = params;
  if (params.matchMode !== "any" || anyMatch == null) {
    const all = searchMatching(reader, params, params.match);
    if (all.hits.length > 0 || anyMatch == null) return { ...all, match: "all" };
  }
  return { ...searchMatching(reader, params, anyMatch), match: "any" };
}

/** One MATCH expression's hits within the filters. Fetches one extra row to report has_more. */
function searchMatching(
  reader: IndexReader,
  params: SearchParams,
  match: string
): { hits: SearchHit[]; hasMore: boolean } {
  const where = filters(
    (name) => `e.${name}`,
    [
      ["role", "=", params.role],
      ["tool_name", "=", params.toolName],
      ["human", "=", params.humanOnly === true ? 1 : undefined],
      ["ts", ">=", params.sinceMs],
      ["ts", "<=", params.untilMs],
    ]
  );
  const rows = reader.query(
    `SELECT e.ws_id, s.title, e.seq, e.part, e.ts, e.role, e.kind, e.tool_name, ` +
      `snippet(events_fts, 0, ?, ?, '…', ${SNIPPET_TOKENS}) AS snippet ` +
      `FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.ws_id = e.ws_id ` +
      `WHERE events_fts MATCH ? AND e.ws_id IN (SELECT value FROM json_each(?))${where.sql} ` +
      `ORDER BY bm25(events_fts) LIMIT ?`,
    [
      SNIPPET_OPEN,
      SNIPPET_CLOSE,
      match,
      JSON.stringify(params.workspaceIds),
      ...where.params,
      params.limit + 1,
    ]
  );
  return {
    hits: rows.slice(0, params.limit).map((row) => ({
      workspaceId: String(row.ws_id),
      title: str(row.title),
      seq: Number(row.seq),
      part: Number(row.part),
      ts: num(row.ts),
      role: String(row.role),
      kind: String(row.kind) as IndexedPartKind,
      toolName: str(row.tool_name),
      snippet: String(row.snippet),
    })),
    hasMore: rows.length > params.limit,
  };
}

export interface SessionSummary {
  workspaceId: string;
  title: string | null;
  name: string | null;
  createdAt: string | null;
  lastTs: number | null;
  archivedAt: string | null;
  agentId: string | null;
  parentWorkspaceId: string | null;
  partCount: number;
  humanCount: number;
  firstAsk: string | null;
}

/** Keyset position in the newest-first session list: after this session. */
export interface SessionCursor {
  lastTs: number;
  workspaceId: string;
}

/** Indexed sessions with at least one part, by last activity, newest first. */
export function listIndexedSessions(
  reader: IndexReader,
  params: {
    workspaceIds: readonly string[];
    sinceMs?: number | null;
    untilMs?: number | null;
    after?: SessionCursor | null;
    limit: number;
  }
): { sessions: SessionSummary[]; next: SessionCursor | null } {
  const where = filters(
    (name) => `s.${name}`,
    [
      ["last_ts", ">=", params.sinceMs],
      ["last_ts", "<=", params.untilMs],
    ]
  );
  const after = params.after;
  const rows = reader.query(
    `SELECT s.* FROM sessions s JOIN watermarks w ON w.ws_id = s.ws_id ` +
      `WHERE s.ws_id IN (SELECT value FROM json_each(?)) AND s.part_count > 0${where.sql}` +
      (after ? ` AND (s.last_ts < ? OR (s.last_ts = ? AND s.ws_id > ?))` : "") +
      ` ORDER BY s.last_ts DESC, s.ws_id ASC LIMIT ?`,
    [
      JSON.stringify(params.workspaceIds),
      ...where.params,
      ...(after ? [after.lastTs, after.lastTs, after.workspaceId] : []),
      params.limit + 1,
    ]
  );
  const sessions = rows.slice(0, params.limit).map(
    (row): SessionSummary => ({
      workspaceId: String(row.ws_id),
      title: str(row.title),
      name: str(row.name),
      createdAt: str(row.created_at),
      lastTs: num(row.last_ts),
      archivedAt: str(row.archived_at),
      agentId: str(row.agent_id),
      parentWorkspaceId: str(row.parent_ws_id),
      partCount: Number(row.part_count),
      humanCount: Number(row.human_count),
      firstAsk: str(row.first_ask),
    })
  );
  const last = sessions.at(-1);
  return {
    sessions,
    next:
      rows.length > params.limit && last
        ? { lastTs: last.lastTs ?? 0, workspaceId: last.workspaceId }
        : null,
  };
}

export interface IndexedPartRow {
  seq: number;
  part: number;
  ts: number | null;
  role: string;
  kind: IndexedPartKind;
  toolName: string | null;
  content: string;
}

/** Parts of one session in transcript order from (seq, part), at most `limit`. */
export function readIndexedParts(
  reader: IndexReader,
  params: {
    workspaceId: string;
    from: { seq: number; part: number };
    toSeq?: number | null;
    limit: number;
  }
): { parts: IndexedPartRow[]; hasMore: boolean } {
  const rows = reader.query(
    `SELECT seq, part, ts, role, kind, tool_name, content FROM events ` +
      `WHERE ws_id = ? AND (seq > ? OR (seq = ? AND part >= ?))` +
      (params.toSeq != null ? ` AND seq <= ?` : "") +
      ` ORDER BY seq, part LIMIT ?`,
    [
      params.workspaceId,
      params.from.seq,
      params.from.seq,
      params.from.part,
      ...(params.toSeq != null ? [params.toSeq] : []),
      params.limit + 1,
    ]
  );
  return {
    parts: rows.slice(0, params.limit).map((row) => ({
      seq: Number(row.seq),
      part: Number(row.part),
      ts: num(row.ts),
      role: String(row.role),
      kind: String(row.kind) as IndexedPartKind,
      toolName: str(row.tool_name),
      content: String(row.content),
    })),
    hasMore: rows.length > params.limit,
  };
}
