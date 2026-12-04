import React from "react";
import {
  CircleDot,
  GitBranch,
  Layers,
  RefreshCcw,
  Shrink,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { z } from "zod";
import { cn } from "@/common/lib/utils";
import type { SessionHistoryToolArgs, SessionHistoryToolResult } from "@/common/types/tools";
import { isPlainObject } from "@/common/utils/isPlainObject";
import { TOOL_DEFINITIONS } from "@/common/utils/tools/toolDefinitions";
import { escapeRegex } from "@/browser/utils/highlighting/highlightSearchTerms";
import { JsonHighlight } from "./Shared/HighlightedCode";
import {
  DetailContent,
  DetailLabel,
  ErrorBox,
  ExpandIcon,
  LoadingDots,
  StatusIndicator,
  ToolContainer,
  ToolDetails,
  ToolHeader,
  ToolIcon,
} from "./Shared/ToolPrimitives";
import { redactToolResultAttachmentsForDisplay } from "./Shared/toolResultDisplay";
import {
  getStatusDisplay,
  normalizeToolResultForRendering,
  unwrapResult,
  useToolExpansion,
  type ToolStatus,
} from "./Shared/toolUtils";

/**
 * Transcript card for the `session_history` tool, which reads earlier context windows back
 * after a rollover. The header states the action, the query or target, and the result count.
 * Expanded, the request shows as filter chips and each action gets its own view: a window
 * rail for list_windows, rows grouped by window for search/list_items, and a paged excerpt
 * for read_item. Raw JSON stays one click away.
 *
 * Mirrors the backend (TOOL_DEFINITIONS.session_history / session_history.ts): results are
 * validated against the tool's result schema because they flow verbatim from persisted
 * transcripts; a malformed result degrades to a status note plus the raw JSON.
 */

type SessionHistoryAction = SessionHistoryToolArgs["action"];
type SessionHistoryItem = NonNullable<SessionHistoryToolResult["items"]>[number];
type SessionHistoryWindow = NonNullable<SessionHistoryToolResult["windows"]>[number];
type SessionHistoryWarning = NonNullable<SessionHistoryToolResult["warnings"]>[number];

// Warnings are advisory, so a persisted result carrying a newer backend's warning code must
// still render its rows (the code renders verbatim). The tool's result schema stays strict
// because the backend emits only known codes.
const DisplayResultSchema = TOOL_DEFINITIONS.session_history.resultSchema.extend({
  warnings: z.array(z.string()).optional(),
});
type SessionHistoryDisplayResult = z.infer<typeof DisplayResultSchema>;

const ACTION_VERBS: Record<SessionHistoryAction, string> = {
  list_windows: "List windows",
  list_items: "List items",
  search: "Search",
  read_item: "Read item",
  list_sessions: "List sessions",
  read: "Read",
};

// Error codes documented on the result schema. Unknown codes render verbatim.
// filters_unsupported depends on the action: see FILTERS_UNSUPPORTED_MESSAGES.
const ERROR_MESSAGES: Record<string, string> = {
  query_required: "search needs a query.",
  item_id_required: "read_item needs an item_id.",
  task_not_found: "No readable sub-agent history for this task.",
  session_unavailable: "That session's history has been removed.",
  item_not_found: "No row with that item_id in this history.",
  history_changed: "History changed while reading.",
  history_timeout: "The read did not finish in time.",
  history_unavailable: "History could not be read.",
  project_scope_required: 'This action needs scope "project".',
  scope_unsupported: 'scope "project" offers list_sessions, search and read.',
  project_scope_unavailable: "No project history is available for this workspace.",
  workspace_not_in_project: "That workspace is not in this project.",
  workspace_id_required: "read needs a workspace_id.",
  query_has_no_terms: "The query has no searchable words.",
  invalid_date: "since/until must be ISO dates.",
  invalid_cursor: "The cursor is not one this tool returned.",
  invalid_item_id: "Item IDs in project scope are history sequence numbers.",
  index_unavailable: "The project history index could not be read.",
};

// Mirrors the backend check (session_history.ts): role, tool_name and max_chars_per_item are
// rejected outside list_items/search, and recent_first only on read_item. list_items and
// search never return this code, but a persisted or newer result may, so their line names
// no specific filter.
const FILTERS_UNSUPPORTED_MESSAGES: Record<SessionHistoryAction, string> = {
  list_windows: "list_windows does not accept role, tool_name or max_chars_per_item.",
  read_item: "read_item does not accept role, tool_name, max_chars_per_item or recent_first.",
  list_items: "list_items rejected one of the requested filters.",
  search: "search rejected one of the requested filters.",
  list_sessions: "list_sessions accepts since, until, cursor, limit and max_chars_per_item.",
  read: "read accepts workspace_id, from_item, to_item, cursor, limit and max_chars_per_item.",
};

const WARNING_MESSAGES: Record<SessionHistoryWarning, string> = {
  oversized_rows_skipped: "Some rows were too large to read and were skipped.",
  malformed_rows_skipped: "Some rows were malformed and were skipped.",
};

interface BoundaryPresentation {
  label: string;
  icon: LucideIcon;
  /** Static Tailwind classes (tone ink + tinted border) for the rail node and its chip. */
  tone: string;
}

// boundaryKind is "root" for the first window, otherwise the context-boundary kind that
// opened it (CONTEXT_BOUNDARY_KINDS). Anything else renders its raw kind in ask-mode ink.
const BOUNDARIES: Record<string, BoundaryPresentation> = {
  root: { label: "start", icon: CircleDot, tone: "text-muted border-muted/45" },
  compaction: { label: "compaction", icon: Shrink, tone: "text-plan-mode border-plan-mode/45" },
  reset: { label: "reset", icon: RefreshCcw, tone: "text-warning border-warning/45" },
};

const ROLE_TONES: Record<string, string> = {
  user: "text-foreground border-foreground/35",
  assistant: "text-ask-mode border-ask-mode/35",
  system: "text-muted border-muted/35",
};
const FALLBACK_ROLE_TONE = "text-muted border-muted/35";

/** Own-key lookup: keys come from persisted transcripts, so "constructor" must not hit Object members. */
function lookup<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function errorMessage(action: SessionHistoryAction, code: string): string {
  if (code === "filters_unsupported") return FILTERS_UNSUPPORTED_MESSAGES[action];
  return lookup(ERROR_MESSAGES, code) ?? code;
}

function boundaryOf(kind: string): BoundaryPresentation {
  return (
    lookup(BOUNDARIES, kind) ?? {
      label: kind,
      icon: Layers,
      tone: "text-ask-mode border-ask-mode/45",
    }
  );
}

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

function plural(n: number, more: boolean, singular: string, pluralForm: string): string {
  return n === 1 && !more ? singular : pluralForm;
}

/**
 * Where the item's text starts in its row, as the backend reported it (startCharOffset).
 * Results persisted before that field existed return null, and the card never infers a start
 * for them: offset_chars can be clamped or rounded back to keep a surrogate pair whole, and a
 * search snippet that reaches the row end may or may not have started mid-row. A start that
 * contradicts the reported continuation is ignored the same way.
 */
function startOf(item: SessionHistoryItem): number | null {
  const start = item.startCharOffset;
  if (start == null) return null;
  if (item.nextCharOffset != null && item.nextCharOffset !== start + item.text.length) return null;
  return start;
}

/** Returned characters: an exact `chars X–Y` range when the start is known, else a count. */
function charsLabel(item: SessionHistoryItem): string {
  const start = startOf(item);
  return start == null
    ? `${formatCount(item.text.length)} chars`
    : `chars ${formatCount(start)}–${formatCount(start + item.text.length)}`;
}

// What a result's rows are called in the header count, per action (read_item counts chars).
const COUNT_NOUNS: Record<Exclude<SessionHistoryAction, "read_item">, [string, string]> = {
  list_windows: ["window", "windows"],
  list_items: ["item", "items"],
  search: ["match", "matches"],
  list_sessions: ["session", "sessions"],
  read: ["part", "parts"],
};

function rowCount(args: SessionHistoryToolArgs, result: SessionHistoryDisplayResult): number {
  if (args.action === "list_windows") return result.windows?.length ?? 0;
  return (projectItems(args, result) ?? result.items ?? []).length;
}

function countLabel(
  args: SessionHistoryToolArgs,
  result: SessionHistoryDisplayResult | null
): string | null {
  if (!result?.success) return null;
  const action = args.action;
  if (action === "read_item") {
    const item = result.items?.at(0);
    return item == null ? null : charsLabel(item);
  }
  const more = result.has_more === true;
  const n = rowCount(args, result);
  const [singular, pluralForm] = COUNT_NOUNS[action];
  return `${n}${more ? "+" : ""} ${plural(n, more, singular, pluralForm)}`;
}

/**
 * Malformed warnings must not fail the parse and hide the rows. Keeps only string codes,
 * deduplicated because each code keys its note line.
 */
function sanitizeWarnings(value: unknown): unknown {
  if (!isPlainObject(value) || !Object.hasOwn(value, "warnings")) return value;
  const { warnings, ...rest } = value;
  const entries: unknown[] = Array.isArray(warnings) ? warnings : [];
  const codes = [...new Set(entries.filter((code): code is string => typeof code === "string"))];
  return codes.length > 0 ? { ...rest, warnings: codes } : rest;
}

function parseResult(result: unknown): SessionHistoryDisplayResult | null {
  // normalizeToolResultForRendering unwraps the SDK JSON container, strips hook fields and
  // maps a nested bare `{ error }` onto `{ success: false, error }`.
  const parsed = DisplayResultSchema.safeParse(
    sanitizeWarnings(normalizeToolResultForRendering(result))
  );
  return parsed.success ? parsed.data : null;
}

// Labels can come from persisted results (unknown roles/boundary kinds), so the chip is
// bounded by its container and shrinks, truncating its text, instead of widening the row.
const Chip: React.FC<{ tone: string; icon?: LucideIcon; children: React.ReactNode }> = (props) => {
  const Icon = props.icon;
  return (
    <span
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1 rounded border px-1 py-0.5 text-[9px] leading-none font-medium uppercase",
        props.tone
      )}
    >
      {Icon && <Icon aria-hidden="true" className="h-[9px] w-[9px] shrink-0" />}
      <span className="min-w-0 truncate">{props.children}</span>
    </span>
  );
};

/** Marks text cut off before or after the returned characters. */
const Cut: React.FC = () => <span className="text-muted">…</span>;

const SectionLabel: React.FC<{ children: React.ReactNode }> = (props) => (
  <div className="text-muted mb-1.5 text-[10px] tracking-wide uppercase">{props.children}</div>
);

/** Header summary: what the call looked for. `fill` gives the target the leftover width. */
const HeaderSummary: React.FC<{ args: SessionHistoryToolArgs; fill: boolean }> = (props) => {
  const { action, query, item_id: itemId, window_id: windowId } = props.args;
  if (action === "search" && query) {
    return <span className="text-foreground min-w-0 truncate">“{query}”</span>;
  }
  const target = action === "read_item" ? itemId : action === "list_items" ? windowId : null;
  if (!target) return null;
  return (
    <span className={cn("text-muted min-w-0 truncate text-[10px]", props.fill && "flex-1")}>
      {target}
    </span>
  );
};

// The request as filter chips, in display order: each entry names its chip or returns null.
const SCOPE_CHIPS: Array<[string, (args: SessionHistoryToolArgs) => string | null | undefined]> = [
  ["scope", (args) => (args.scope === "project" ? "project" : null)],
  ["workspace", (args) => args.workspace_id],
  ["task", (args) => args.task_id],
  // list_items already names its window in the header.
  ["window", (args) => (args.action === "list_items" ? null : args.window_id)],
  ["role", (args) => args.role],
  ["tool", (args) => args.tool_name],
  ["order", (args) => (args.recent_first ? "newest first" : null)],
  ["limit", (args) => (args.limit != null ? formatCount(args.limit) : null)],
  [
    "snippet",
    (args) =>
      args.max_chars_per_item != null ? `${formatCount(args.max_chars_per_item)} chars` : null,
  ],
  ["offset", (args) => (args.offset_chars != null ? formatCount(args.offset_chars) : null)],
  ["page", (args) => (args.limit_chars != null ? `${formatCount(args.limit_chars)} chars` : null)],
];

/** The request as readable filter chips instead of a JSON blob. */
const ScopeChips: React.FC<{ args: SessionHistoryToolArgs }> = (props) => {
  const chips = SCOPE_CHIPS.flatMap(([key, valueOf]): Array<[string, string]> => {
    const value = valueOf(props.args);
    return value ? [[key, value]] : [];
  });
  if (chips.length === 0) return null;
  return (
    <div
      data-testid="session-history-scope"
      className="flex min-w-0 flex-wrap items-center gap-1.5"
    >
      {chips.map(([key, value]) => (
        <span
          key={key}
          className="inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-white/10 px-1.5 py-px text-[10px]"
        >
          <span className="text-muted shrink-0">{key}</span>
          <span className="text-foreground min-w-0 truncate">{value}</span>
        </span>
      ))}
    </div>
  );
};

/**
 * Lights every case-insensitive literal occurrence of the query, matching the backend's
 * escaped `iu` search. React nodes, not HTML strings: history text is attacker-controlled.
 */
const HighlightedText: React.FC<{ text: string; query: string | null }> = (props) => {
  if (!props.query) return <>{props.text}</>;
  // The capture group makes split() keep matches at odd indices.
  const parts = props.text.split(new RegExp(`(${escapeRegex(props.query)})`, "giu"));
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="bg-ask-mode/30 text-foreground rounded-[2px] px-px">
            {part}
          </mark>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        )
      )}
    </>
  );
};

/** list_windows: a vertical rail of context windows, each opened by its boundary. */
const WindowRail: React.FC<{ windows: SessionHistoryWindow[]; recentFirst: boolean }> = (props) => {
  const maxItems = Math.max(1, ...props.windows.map((w) => w.itemCount));
  return (
    <div className="bg-code-bg rounded px-3 py-2">
      <SectionLabel>
        Context windows · {props.recentFirst ? "newest first" : "oldest first"}
      </SectionLabel>
      {props.windows.map((entry, i) => {
        const boundary = boundaryOf(entry.boundaryKind);
        const Icon = boundary.icon;
        return (
          <div
            // A window ID can recur (one entry per contiguous run in repaired history).
            key={`${entry.windowId}:${i}`}
            data-testid="session-history-window"
            className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-stretch gap-2.5"
          >
            <div className="flex flex-col items-center">
              <span
                className={cn(
                  "bg-background mt-1 flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-full border",
                  boundary.tone
                )}
              >
                <Icon aria-hidden="true" className="h-2.5 w-2.5" />
              </span>
              {i < props.windows.length - 1 && <span className="bg-border w-px flex-1" />}
            </div>
            <div className="min-w-0 pt-1 pb-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-foreground min-w-0 truncate">{entry.windowId}</span>
                <Chip tone={boundary.tone}>{boundary.label}</Chip>
              </div>
              <div className="bg-muted/15 mt-[5px] h-[3px] rounded-sm">
                <div
                  className="bg-ask-mode/55 h-full rounded-sm"
                  style={{ width: `${(entry.itemCount / maxItems) * 100}%` }}
                />
              </div>
            </div>
            <span className="text-muted pt-[5px] text-[10px] whitespace-nowrap">
              {formatCount(entry.itemCount)} {entry.itemCount === 1 ? "item" : "items"}
            </span>
          </div>
        );
      })}
    </div>
  );
};

/** list_items / search: rows grouped under their window, snippet with the match lit. */
const ItemList: React.FC<{ items: SessionHistoryItem[]; query: string | null }> = (props) => {
  // Consecutive rows of one window share a group; a recurring window opens a new group.
  const groups: Array<{ windowId: string; items: SessionHistoryItem[] }> = [];
  for (const item of props.items) {
    const last = groups.at(-1);
    if (last?.windowId === item.windowId) last.items.push(item);
    else groups.push({ windowId: item.windowId, items: [item] });
  }
  return (
    <div className="bg-code-bg flex max-h-[320px] flex-col gap-2.5 overflow-y-auto rounded px-3 py-2">
      {/* Rows are snippets: a leading cut is marked only when the result reports a start
          (startCharOffset), a trailing cut when it reports a continuation (nextCharOffset). */}
      <div className="text-muted -mb-1 text-[10px] tracking-wide uppercase">Snippets</div>
      {groups.map((group, gi) => (
        <div key={`${group.windowId}:${gi}`}>
          <div className="mb-1.5 flex min-w-0 items-center gap-2">
            <Layers aria-hidden="true" className="text-muted h-[11px] w-[11px] shrink-0" />
            <span className="text-muted min-w-0 truncate text-[10px]">{group.windowId}</span>
            <span className="border-border min-w-4 flex-1 border-t border-dotted" />
          </div>
          <div className="flex flex-col gap-1.5">
            {group.items.map((item, ii) => (
              <div
                key={`${item.itemId}:${ii}`}
                data-testid="session-history-item"
                className="grid grid-cols-[64px_minmax(0,1fr)] gap-2.5"
              >
                <div className="flex min-w-0 flex-col items-start gap-[3px]">
                  <Chip tone={lookup(ROLE_TONES, item.role) ?? FALLBACK_ROLE_TONE}>
                    {item.role}
                  </Chip>
                  {/* Item IDs are long opaque refs; the full value is in the raw JSON. */}
                  <span className="text-muted max-w-full truncate text-[10px]">{item.itemId}</span>
                </div>
                <div
                  data-testid="session-history-snippet"
                  className="text-foreground min-w-0 font-sans text-[12px] leading-normal break-words whitespace-pre-wrap"
                >
                  {(startOf(item) ?? 0) > 0 && <Cut />}
                  <HighlightedText text={item.text} query={props.query} />
                  {item.nextCharOffset != null && <Cut />}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
};

/** read_item: one row as a transcript excerpt, with where its character page continues. */
const ReadExcerpt: React.FC<{ item: SessionHistoryItem }> = (props) => {
  const item = props.item;
  return (
    <div data-testid="session-history-excerpt" className="bg-code-bg rounded px-3 py-2">
      <div className="mb-1.5 flex min-w-0 items-center gap-2">
        <Chip tone={lookup(ROLE_TONES, item.role) ?? FALLBACK_ROLE_TONE}>{item.role}</Chip>
        {/* The ~90-char item ID absorbs the shrink so the role chip keeps its content width at
            phone widths (flex-1 has a zero basis); min-w-16 keeps a sliver of the ID when a
            long unknown role label still has to truncate. */}
        <span className="text-muted min-w-16 flex-1 truncate text-[10px]">
          {item.itemId} · {item.windowId}
        </span>
      </div>
      <div className="text-foreground max-h-[180px] overflow-y-auto border-l-2 border-white/10 pl-2.5 font-sans text-[12px] leading-[1.55] break-words whitespace-pre-wrap">
        {item.text.length === 0 ? (
          <span className="text-muted italic">No text at the requested offset.</span>
        ) : (
          <>
            {(startOf(item) ?? 0) > 0 && <Cut />}
            {item.text}
            {item.nextCharOffset != null && <Cut />}
          </>
        )}
      </div>
      <div data-testid="session-history-page" className="text-muted mt-1.5 text-[10px]">
        {charsLabel(item)}
        {item.nextCharOffset != null
          ? ` · continues at offset ${formatCount(item.nextCharOffset)}`
          : " · end of item"}
      </div>
    </div>
  );
};

// has_more guidance names only options the action accepts: the backend rejects role and
// tool_name on list_windows, and a smaller limit never reveals omitted results.
const HAS_MORE_NOTES: Record<Exclude<SessionHistoryAction, "read_item">, string> = {
  list_windows: "More windows exist beyond this response.",
  list_items:
    "More rows exist beyond this response. Narrow with window_id, role or tool_name, or walk newest-first with recent_first.",
  search:
    "More matches exist beyond this response. Narrow with window_id, role or tool_name, or walk newest-first with recent_first.",
  list_sessions: "More sessions exist: continue with next_cursor.",
  read: "More parts exist: continue with next_cursor.",
};

const PROJECT_SEARCH_MORE_NOTE =
  "More matches exist beyond this response. Narrow with workspace_id, role, tool_name, human_only or dates.";

type ProjectRows = (result: SessionHistoryDisplayResult) => SessionHistoryItem[];
type ProjectSession = NonNullable<SessionHistoryDisplayResult["sessions"]>[number];

function sessionItem(session: ProjectSession): SessionHistoryItem {
  return {
    itemId: session.workspace_id,
    windowId: "sessions",
    role: session.archived ? "archived" : (session.agent_id ?? "chat"),
    text: [session.title ?? session.name, session.first_ask].filter(Boolean).join("\n"),
  };
}

/**
 * scope "project" results as card rows, so the snippet list renders them: search hits and read
 * parts grouped under their workspace, sessions under one "sessions" group.
 */
const PROJECT_ROWS: Record<string, ProjectRows> = {
  list_sessions: (result) => (result.sessions ?? []).map(sessionItem),
  read: (result) =>
    (result.parts ?? []).map((part) => ({
      itemId: `${part.item_id}.${part.part}`,
      windowId: result.workspace_id ?? "",
      role: part.role,
      text: part.text,
    })),
  search: (result) =>
    (result.hits ?? []).map((hit) => ({
      itemId: `${hit.item_id}.${hit.part}`,
      windowId: hit.title ?? hit.workspace_id,
      role: hit.role,
      text: hit.snippet,
    })),
};

function projectItems(
  args: SessionHistoryToolArgs,
  result: SessionHistoryDisplayResult
): SessionHistoryItem[] | null {
  const rows = args.scope === "project" ? lookup(PROJECT_ROWS, args.action) : undefined;
  return rows ? rows(result) : null;
}

interface NoteLine {
  key: string;
  warn: boolean;
  text: string;
}

function hasMoreLine(
  action: SessionHistoryAction,
  project: boolean,
  result: SessionHistoryDisplayResult
): NoteLine | null {
  // read_item never reports has_more.
  if (!result.has_more || action === "read_item") return null;
  const text = project && action === "search" ? PROJECT_SEARCH_MORE_NOTE : HAS_MORE_NOTES[action];
  return { key: "more", warn: false, text };
}

function coverageLine(result: SessionHistoryDisplayResult): NoteLine | null {
  const coverage = result.coverage;
  if (coverage == null || coverage.pending === 0) return null;
  return {
    key: "coverage",
    warn: true,
    text: `${formatCount(coverage.pending)} of ${formatCount(coverage.sessions)} sessions are not indexed yet; results are partial.`,
  };
}

/** The index's size cap dropped everything before this time, so older history cannot be found. */
function horizonLine(result: SessionHistoryDisplayResult): NoteLine | null {
  const since = result.coverage?.indexed_since;
  if (since == null) return null;
  // The ISO date part: the day is what a reader needs, and it reads the same in every locale.
  const day = since.slice(0, 10);
  return { key: "horizon", warn: false, text: `History before ${day} is no longer indexed.` };
}

function noteLines(
  action: SessionHistoryAction,
  project: boolean,
  result: SessionHistoryDisplayResult
): NoteLine[] {
  const truncated: NoteLine | null = result.truncated
    ? { key: "cut", warn: false, text: "Text was shortened to fit the response size limit." }
    : null;
  // Unknown (newer) warning codes render verbatim; the prefix keeps a code such as "more" from
  // colliding with the keys above.
  const warnings = (result.warnings ?? []).map((warning) => ({
    key: `warning:${warning}`,
    warn: true,
    text: lookup(WARNING_MESSAGES, warning) ?? warning,
  }));
  return [
    hasMoreLine(action, project, result),
    truncated,
    coverageLine(result),
    horizonLine(result),
    ...warnings,
  ].filter((line): line is NoteLine => line != null);
}

const ResultNotes: React.FC<{
  action: SessionHistoryAction;
  project: boolean;
  result: SessionHistoryDisplayResult;
}> = (props) => {
  const lines = noteLines(props.action, props.project, props.result);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-[3px]">
      {lines.map((line) => (
        <div
          key={line.key}
          className={cn(
            "flex items-start gap-1.5 text-[10.5px]",
            line.warn ? "text-warning" : "text-muted"
          )}
        >
          {line.warn ? (
            <TriangleAlert aria-hidden="true" className="mt-px h-[11px] w-[11px] shrink-0" />
          ) : (
            <span className="shrink-0">·</span>
          )}
          {/* A verbatim unknown code can be one long unbroken token. */}
          <span className="min-w-0 wrap-anywhere">{line.text}</span>
        </div>
      ))}
    </div>
  );
};

const RawToggle: React.FC<{ args: SessionHistoryToolArgs; result: unknown }> = (props) => {
  const [open, setOpen] = React.useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="text-muted hover:text-foreground flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-[10px]"
      >
        <ExpandIcon expanded={open}>▶</ExpandIcon>
        raw input / output
      </button>
      {open && (
        <div className="mt-1.5 grid gap-2">
          <div>
            <DetailLabel>Input</DetailLabel>
            <DetailContent>
              <JsonHighlight value={props.args} />
            </DetailContent>
          </div>
          {props.result != null && (
            <div>
              <DetailLabel>Output</DetailLabel>
              <DetailContent>
                <JsonHighlight value={props.result} />
              </DetailContent>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// Body when no parsed result applies (mid-flight, interrupted, redacted, or a corrupt result).
const STATUS_NOTES: Record<ToolStatus, string> = {
  pending: "Waiting to read session history…",
  executing: "Reading session history",
  backgrounded: "Reading session history",
  completed: "Result unavailable.",
  failed: "The read failed.",
  interrupted: "Interrupted before the read finished.",
  redacted: "Result redacted.",
};

const StatusNote: React.FC<{ status: ToolStatus }> = (props) => {
  const loading = props.status === "executing" || props.status === "backgrounded";
  return (
    <div className="text-muted py-1 italic">
      {STATUS_NOTES[props.status]}
      {loading && <LoadingDots />}
    </div>
  );
};

const FailureNote: React.FC<{
  action: SessionHistoryAction;
  result: SessionHistoryDisplayResult;
}> = (props) => (
  // wrap-anywhere: an unknown error code or a notice can be one long unbroken token.
  <ErrorBox data-testid="session-history-error" className="wrap-anywhere">
    <div>
      {props.result.error != null
        ? errorMessage(props.action, props.result.error)
        : STATUS_NOTES.failed}
    </div>
    {props.result.notice && (
      <div className="text-muted mt-[3px] text-[10.5px]">{props.result.notice}</div>
    )}
  </ErrorBox>
);

const ResultBody: React.FC<{
  args: SessionHistoryToolArgs;
  result: SessionHistoryDisplayResult | null;
  status: ToolStatus;
}> = (props) => {
  const { args, result } = props;
  if (result == null) return <StatusNote status={props.status} />;
  if (!result.success) return <FailureNote action={args.action} result={result} />;
  const empty = (message: string) => <div className="text-muted py-1 italic">{message}</div>;
  const project = projectItems(args, result);
  if (project != null) {
    // Snippets carry the index's own match marks, so no query highlight is layered on top.
    return project.length > 0 ? (
      <ItemList items={project} query={null} />
    ) : (
      empty("No matching rows.")
    );
  }
  const items = result.items ?? [];
  switch (args.action) {
    case "list_windows": {
      const windows = result.windows ?? [];
      return windows.length > 0 ? (
        <WindowRail windows={windows} recentFirst={args.recent_first === true} />
      ) : (
        empty("No matching windows.")
      );
    }
    case "list_items":
    case "search":
      return items.length > 0 ? (
        <ItemList items={items} query={args.action === "search" ? (args.query ?? null) : null} />
      ) : (
        empty("No matching rows.")
      );
    case "read_item": {
      const item = items.at(0);
      return item != null ? <ReadExcerpt item={item} /> : empty("No row returned.");
    }
    case "list_sessions":
    case "read":
      // Project-only actions without scope "project" fail before returning rows.
      return empty("No rows returned.");
  }
};

interface SessionHistoryToolCallProps {
  args: SessionHistoryToolArgs;
  result?: unknown;
  status?: ToolStatus;
  /** Initial expansion fallback (until the user toggles this tool in the workspace). */
  defaultExpanded?: boolean;
}

export const SessionHistoryToolCall: React.FC<SessionHistoryToolCallProps> = (props) => {
  const status = props.status ?? "pending";
  const { expanded, toggleExpanded } = useToolExpansion(props.defaultExpanded ?? false);
  const args = props.args;
  const result = parseResult(props.result);
  const count = countLabel(args, result);
  const readItem = args.action === "read_item" && result?.success ? result.items?.at(0) : undefined;
  // An exact range can be wide (seven-digit offsets). Rather than truncating an endpoint or
  // overflowing a narrow card, the header wraps: the item ID fills leftover space (zero flex
  // basis) and the range moves to a second line together with the status. Other headers,
  // including legacy read_item results, keep their single-line layout.
  const wideCount = readItem != null && startOf(readItem) != null;
  const countNode = count != null && (
    <span className="text-muted shrink-0 text-[10px] whitespace-nowrap">{count}</span>
  );
  // A completed call whose output is present but is not a parsed success shows as failed in
  // the header: hasFailureResult checks only the outer SDK wrapper, so a wrapped failure or
  // nested bare `{ error }` arrives as "completed". Output that fails the result schema keeps
  // the "Result unavailable" diagnostic in the body. Absent output keeps its transport status.
  const headerStatus: ToolStatus =
    status === "completed" && props.result != null && result?.success !== true ? "failed" : status;
  const statusNode = (
    <StatusIndicator status={headerStatus}>{getStatusDisplay(headerStatus)}</StatusIndicator>
  );

  return (
    <ToolContainer expanded={expanded}>
      <ToolHeader onClick={toggleExpanded} className={wideCount ? "flex-wrap" : undefined}>
        <ExpandIcon expanded={expanded}>▶</ExpandIcon>
        <ToolIcon toolName="session_history" />
        <span className="text-secondary shrink-0 font-medium whitespace-nowrap">
          {ACTION_VERBS[args.action]}
        </span>
        {args.task_id && (
          <Chip tone="text-plan-mode border-plan-mode/35" icon={GitBranch}>
            sub-agent
          </Chip>
        )}
        <HeaderSummary args={args} fill={wideCount} />
        {wideCount ? (
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {countNode}
            {statusNode}
          </span>
        ) : (
          <>
            {countNode}
            {statusNode}
          </>
        )}
      </ToolHeader>

      {expanded && (
        <ToolDetails>
          <div className="flex flex-col gap-2">
            <ScopeChips args={args} />
            <ResultBody args={args} result={result} status={status} />
            {result?.success && (
              <ResultNotes
                action={args.action}
                project={args.scope === "project"}
                result={result}
              />
            )}
            {result?.success && result.notice && (
              <div className="text-muted text-[10px] wrap-anywhere opacity-70">{result.notice}</div>
            )}
            {/* Same attachment redaction as GenericToolCall: a legacy content-style result
                must not push encoded media through JSON highlighting. */}
            <RawToggle
              args={args}
              result={redactToolResultAttachmentsForDisplay(unwrapResult(props.result))}
            />
          </div>
        </ToolDetails>
      )}
    </ToolContainer>
  );
};
