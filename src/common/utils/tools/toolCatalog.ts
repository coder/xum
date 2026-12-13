/**
 * Tool search catalog (Phase 1).
 *
 * Client-side deferred tool loading: MCP tool schemas (and, with native
 * deferral, a few rarely used built-ins) stay out of the model-visible tool
 * list until the model discovers them via the `tool_catalog_search` tool. All
 * tools remain in the `tools:` record passed to streamText; the AI
 * SDK's `prepareStep` → `activeTools` mechanism only scopes what is advertised
 * to the model on each step, so this works with every provider.
 *
 * Anthropic prompt-cache models use native deferred loading instead (#5262):
 * every tool is sent on every request, deferred tools carry
 * `providerOptions.anthropic.deferLoading`, and search results reach the model
 * as `tool_reference` blocks. Rescoping `activeTools` would rewrite the cached
 * tools block after each search (#5250).
 *
 * Everything in this module is pure and deterministic (no I/O) so the gating
 * matrix, scoring, and activation semantics are unit-testable without mocking
 * aiService or streamText.
 */

import assert from "@/common/utils/assert";
import type {
  AssistantModelMessage,
  Tool,
  ToolCallPart,
  ToolModelMessage,
  ToolResultPart,
} from "ai";
import type { ModelMessage, MuxMessage } from "@/common/types/message";
import type { ToolSearchToolResult } from "@/common/types/tools";
import { cloneToolPreservingDescriptors } from "@/common/utils/tools/cloneToolPreservingDescriptors";
import { buildRequiredToolPatterns, type ToolPolicy } from "@/common/utils/tools/toolPolicy";
import type { ToolName } from "@/common/utils/tools/toolDefinitions";

export const TOOL_SEARCH_TOOL_NAME = "tool_catalog_search";
export const LEGACY_TOOL_SEARCH_TOOL_NAME = "tool_search";

/** Default / max number of matches returned by a tool_catalog_search call. */
export const TOOL_SEARCH_DEFAULT_LIMIT = 10;
export const TOOL_SEARCH_MAX_LIMIT = 25;

/**
 * Native deferral (#5262) applies only when the deferred definitions
 * (description + JSON input schema) total at least this many characters
 * (#5405). Each search costs one extra request that re-reads the whole cached
 * transcript, while deferral saves the definitions' cached-read cost on every
 * request, so small catalogs cost more with deferral than without.
 *
 * Measured on Sonnet 5.5 (eval on #5405), ~2.7 chars per wire token:
 * - Short 4-turn sessions with 2-3 searches break even at ~25k deferred tokens.
 * - A model of 154 real local sessions (median 45 requests, ~1 extra search
 *   round trip at ~150k context) breaks even at ~3-5k tokens; deferral is
 *   cheaper in 99% of them at ~8k tokens.
 * Real sessions are mostly long, so the cutoff sits near ~8k tokens: short
 * sessions on catalogs between ~8k and ~25k tokens can still cost a few
 * percent more. The decision depends only on the deferred tool set, so it is
 * stable across turns.
 */
export const NATIVE_TOOL_SEARCH_MIN_DEFERRED_CHARS = 24_000;

/**
 * Built-in tools that native deferral also defers, whatever the MCP catalog's
 * size. Each was called in at most 3% of 8,639 local sessions (2026-12), and
 * the overview names each one, so a model that needs one knows to search for
 * it. Deferring them cut Opus 5.5's first flat request by ~2,900 tokens.
 * Scoped search never defers them: that saving was measured on the native path.
 */
const DEFERRED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent_skill_list",
  "ask_user_question",
  "complete_goal",
  "models_list",
  "review_pane_get",
  "set_goal",
  "task_retitle",
  "task_workspace_lifecycle",
  "workflow_resume",
  "workflow_run",
] satisfies ToolName[]);

/**
 * Keyword-search auto-load cap on a single deferred tool definition
 * (description + JSON input schema chars). A weak keyword match must not
 * silently load an oversized definition: once loaded it is carried for the
 * rest of the session (wire tokens on every request plus permanent
 * context-window pressure), while an explicit exact-name lookup costs one
 * extra search round trip (roughly one cached transcript re-read).
 *
 * Chosen from a real 178-tool deferred catalog (2026-10): P95 is ~6.7k chars
 * and the 8-15k band holds frequently wanted tools (page/issue editors), so a
 * lower cap taxes ordinary searches with spurious round trips. Only three
 * pathological query tools exceed 16k (17k/22k/80k chars; the 80k one ranked
 * first for an unrelated query and cost ~31k tokens for the session, #5413
 * audit). At 16k the smallest guarded tool (~6.4k tokens) already costs more
 * to carry over a median ~45-request session than the one re-search trip.
 */
export const TOOL_SEARCH_MAX_AUTOLOAD_DEFINITION_CHARS = 16_000;

/** Wire chars per token for approximate model-facing size labels (same measurement as #5405). */
const TOOL_SEARCH_WIRE_CHARS_PER_TOKEN = 2.7;

/** Size proxy for a tool definition on the wire: description plus JSON input schema. */
function toolDefinitionChars(tool: Tool): number {
  const description = typeof tool.description === "string" ? tool.description.length : 0;
  const schema: unknown = tool.inputSchema;
  const jsonSchema = isPlainRecord(schema) ? schema.jsonSchema : undefined;
  return description + (jsonSchema === undefined ? 0 : (JSON.stringify(jsonSchema) ?? "").length);
}

export interface ToolCatalogEntry {
  name: string;
  description: string;
  /** Flattened input-parameter names + descriptions used for scoring only. */
  paramText: string;
  /** MCP server that provides this tool, when known (used for the catalog overview + scoring). */
  serverName?: string;
  /** A deferred built-in (DEFERRED_BUILTIN_TOOL_NAMES), listed on its own overview line. */
  builtIn?: boolean;
  /**
   * Definition size (description + JSON input schema chars) for the keyword
   * auto-load cap. Optional so hand-built test entries stay small;
   * buildToolCatalog, the only production constructor, always sets it, and an
   * absent value is treated as small (never guarded).
   */
  definitionChars?: number;
}

/**
 * Per-stream mutable tool-search state. Created by aiService after policy
 * filtering, mutated by `tool_catalog_search.execute` (activations) and by the
 * model-fallback rebuild, and read by StreamManager's prepareStep. The object
 * identity must be stable for the lifetime of the stream — mutate in place,
 * never replace.
 */
export interface ToolSearchStreamState {
  /** Catalog entries for deferred tools only. */
  catalog: ToolCatalogEntry[];
  deferredToolNames: Set<string>;
  /** Final post-policy tool record keys (core + deferred). */
  allToolNames: string[];
  /** Deferred tools discovered via tool_catalog_search (or prior-turn history). */
  activatedToolNames: Set<string>;
  /**
   * Native Anthropic deferred loading: deferred tools stay in the request
   * marked `deferLoading`, activeTools is never scoped, and search results
   * are `tool_reference` blocks.
   */
  native: boolean;
}

/**
 * Per-send runtime holder shared between tool creation (getToolsForModel) and
 * stream wiring. `state` is only assigned after the post-policy gate decides
 * the feature is active.
 */
export interface ToolSearchRuntime {
  state?: ToolSearchStreamState;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMuxToolSearchName(toolName: string): boolean {
  return toolName === TOOL_SEARCH_TOOL_NAME || toolName === LEGACY_TOOL_SEARCH_TOOL_NAME;
}

/**
 * Extract a flat scoring string from a tool's input schema. MCP tools carry
 * `jsonSchema()`-wrapped JSON schemas (a `Schema` object with a `jsonSchema`
 * property); on any unexpected shape we fall back to an empty string and score
 * on name + description only.
 */
function extractParamText(tool: Tool): string {
  const schema: unknown = tool.inputSchema;
  if (!isPlainRecord(schema)) {
    return "";
  }
  const jsonSchema = schema.jsonSchema;
  if (!isPlainRecord(jsonSchema)) {
    return "";
  }
  const properties = jsonSchema.properties;
  if (!isPlainRecord(properties)) {
    return "";
  }
  const parts: string[] = [];
  for (const [paramName, paramSchema] of Object.entries(properties)) {
    parts.push(paramName);
    if (isPlainRecord(paramSchema) && typeof paramSchema.description === "string") {
      parts.push(paramSchema.description);
    }
  }
  return parts.join(" ");
}

interface ToolCatalogInputs {
  /** Final post-policy tool record (policy-disabled tools already absent). */
  tools: Record<string, Tool>;
  /** All MCP tool names for this workspace (pre-policy; classified by intersection). */
  mcpToolNames: readonly string[];
  toolPolicy?: ToolPolicy;
  /**
   * Provider-safe MCP tool name → originating server name. Used to group the
   * deferred-catalog overview by server and to score server-name matches.
   */
  mcpToolServers?: Readonly<Record<string, string>>;
  /**
   * Whether PTC (programmatic tool calling) is enabled, i.e. the record's
   * `code_execution` entry is the PTC tool rather than a same-named MCP tool.
   * Presence-sniffing the record is not enough: an MCP server/tool pair can
   * normalize to `code_execution` without PTC being active.
   */
  ptcEnabled?: boolean;
  /**
   * Whether the attempt's model gets Anthropic prompt-cache breakpoints
   * (`supportsAnthropicCache`). Such providers read `tools` as the first part
   * of the cached prefix, so each activation's larger tool list would rewrite
   * the whole cached prefix (#5250); these models use native deferred loading.
   */
  promptCacheActive?: boolean;
  /** The workspace's last overview: reused while it stays true, replaced otherwise. */
  overviewMemo?: ToolCatalogOverviewMemo;
}

interface ToolCatalogClassification {
  catalog: ToolCatalogEntry[];
  deferredToolNames: Set<string>;
  allToolNames: string[];
}

/** Where a deferred tool comes from. */
type DeferredToolSource = "mcp" | "builtIn";

/**
 * The tools of the record that may defer, with their source: MCP tools, plus
 * DEFERRED_BUILTIN_TOOL_NAMES with native deferral (`promptCacheActive`).
 * Never `tool_catalog_search` itself, nor a tool a policy `require` rule
 * matches (required tools must stay advertised so the model can satisfy the
 * requirement).
 */
function deferralCandidates(
  inputs: ToolCatalogInputs
): Array<{ name: string; tool: Tool; source: DeferredToolSource }> {
  const mcpNameSet = new Set(inputs.mcpToolNames);
  const requiredPatterns = buildRequiredToolPatterns(inputs.toolPolicy);
  const sourceOf = (name: string): DeferredToolSource | undefined => {
    if (name === TOOL_SEARCH_TOOL_NAME || requiredPatterns.some((pattern) => pattern.test(name))) {
      return undefined;
    }
    if (mcpNameSet.has(name)) return "mcp";
    return inputs.promptCacheActive === true && DEFERRED_BUILTIN_TOOL_NAMES.has(name)
      ? "builtIn"
      : undefined;
  };
  return Object.entries(inputs.tools).flatMap(([name, tool]) => {
    const source = sourceOf(name);
    return source === undefined ? [] : [{ name, tool, source }];
  });
}

/**
 * Classify the final post-policy tool record into core vs deferred tools.
 *
 * Deferred = deferralCandidates, except that natively MCP tools defer only
 * when their definitions total `NATIVE_TOOL_SEARCH_MIN_DEFERRED_CHARS`
 * (#5405). Intersection semantics absorb policy-disable and PTC-exclusive
 * removals: absent tools never enter the catalog. Tools that an agent switch or
 * a caller policy refuses stay in the record as refusal stubs (toolAssembly),
 * so they do enter it.
 */
export function buildToolCatalog(inputs: ToolCatalogInputs): ToolCatalogClassification {
  const candidates = deferralCandidates(inputs);
  let mcpChars = 0;
  for (const { tool, source } of candidates) {
    if (source === "mcp") mcpChars += toolDefinitionChars(tool);
  }
  const defersMcp =
    inputs.promptCacheActive !== true || mcpChars >= NATIVE_TOOL_SEARCH_MIN_DEFERRED_CHARS;
  const catalog = candidates
    .filter(({ source }) => defersMcp || source !== "mcp")
    .map(
      ({ name, tool, source }): ToolCatalogEntry => ({
        name,
        description: typeof tool.description === "string" ? tool.description : "",
        paramText: extractParamText(tool),
        ...(source === "mcp" ? { serverName: inputs.mcpToolServers?.[name] } : { builtIn: true }),
        definitionChars: toolDefinitionChars(tool),
      })
    );
  return {
    catalog,
    deferredToolNames: new Set(catalog.map((entry) => entry.name)),
    allToolNames: Object.keys(inputs.tools),
  };
}

/** Max tool names listed per server in the catalog overview before eliding. */
const OVERVIEW_MAX_TOOLS_PER_SERVER = 8;

/**
 * Server labels are unbounded user-config map keys; clamp them so a single
 * pathological name cannot bloat the overview. Display-only — grouping still
 * uses the full server name.
 */
const OVERVIEW_MAX_SERVER_LABEL_CHARS = 64;

/**
 * Overall character budget for the generated overview. Tool names are capped
 * at 64 chars by provider rules and per-server lines are capped above, but the
 * number of servers is unbounded — without a total budget a large MCP config
 * could blow up the tool schema / provider request size. Servers beyond the
 * budget collapse into an omitted-count line pointing at search.
 */
const OVERVIEW_MAX_CHARS = 2000;

/**
 * Header marking the generated overview inside tool_catalog_search's
 * description. Also used to strip a previously appended overview so repeated
 * prepareToolSearch calls (post-hook / model-fallback rebuilds receive the
 * already-augmented tool as input) stay idempotent instead of stacking copies.
 */
const OVERVIEW_HEADER = "Deferred tool catalog overview (search to activate):";

/**
 * Explicit terminator for the generated overview block. Stripping removes
 * exactly the marker-delimited region, so arbitrary hook text — including
 * bullet lines a request.assemble middleware appends after the overview —
 * survives re-preparation. Content-shape heuristics (e.g. "consume contiguous
 * bullets") cannot distinguish generated bullets from hook-appended ones.
 */
const OVERVIEW_END_MARKER = "(end of deferred tool catalog overview)";

/** Separator emitted between the base description and the generated block. */
const OVERVIEW_SEPARATOR = "\n\n";

/**
 * Server names are arbitrary user-config map keys. Scrub reserved marker text
 * so a label can neither terminate nor forge the generated block (which would
 * break marker-based stripping and re-stack overviews on rebuilds), and
 * flatten newlines so one label cannot fabricate extra overview lines. Tool
 * names need no scrubbing: buildMcpToolName enforces provider-safe
 * `[a-zA-Z0-9_-]` names that cannot contain marker text.
 *
 * Scrubbing loops to a fixpoint: a single deletion pass can itself synthesize
 * a marker by joining fragments (e.g. "(end of deferred " + HEADER + "tool
 * catalog overview)" becomes the end marker once the embedded header is
 * removed). Each pass strictly shortens the string, so the loop terminates.
 */
function sanitizeServerLabel(label: string): string {
  let sanitized = label.replace(/[\r\n]+/g, " ");
  while (sanitized.includes(OVERVIEW_END_MARKER) || sanitized.includes(OVERVIEW_HEADER)) {
    sanitized = sanitized.split(OVERVIEW_END_MARKER).join("").split(OVERVIEW_HEADER).join("");
  }
  return sanitized;
}

/**
 * Pre-scrub input clamp. The fixpoint scrub is quadratic in the worst case
 * (recursively nested markers force one full rescan per nesting level), so it
 * must only ever run on a bounded prefix — a multi-hundred-KB adversarial key
 * would otherwise stall tool preparation synchronously. 512 chars leaves ample
 * room for the scrub to delete embedded markers and still fill the 64-char
 * display label; clamping can leave a partial marker at the cut, which is
 * harmless because stripping matches only complete markers.
 */
const OVERVIEW_LABEL_SCRUB_INPUT_CHARS = 512;

/**
 * Bounded, sanitized display form of a server name for model-facing output
 * (overview lines and search-result serverName fields). The full name is kept
 * internally for grouping and scoring only — anything sent to the model must
 * be bounded, since a long name repeated across up to 25 search matches could
 * inflate the tool result past provider limits.
 */
function displayServerLabel(server: string): string {
  const wasClamped = server.length > OVERVIEW_LABEL_SCRUB_INPUT_CHARS;
  const sanitized = sanitizeServerLabel(
    wasClamped ? server.slice(0, OVERVIEW_LABEL_SCRUB_INPUT_CHARS) : server
  );
  if (wasClamped || sanitized.length > OVERVIEW_MAX_SERVER_LABEL_CHARS) {
    return `${sanitized.slice(0, OVERVIEW_MAX_SERVER_LABEL_CHARS - 1)}…`;
  }
  return sanitized;
}

/**
 * Remove a previously appended catalog overview from a description, if any.
 * Removes exactly the marker-delimited generated region plus the separator we
 * emitted before it — nothing else. Hook-authored content outside the region
 * (including whitespace-sensitive Markdown such as indented blocks) is
 * preserved verbatim: no trimming.
 */
function stripToolCatalogOverview(description: string): string {
  const start = description.indexOf(OVERVIEW_HEADER);
  if (start === -1) {
    return description;
  }
  const endMarker = description.indexOf(OVERVIEW_END_MARKER, start);
  // The end marker is always emitted with the header; if a hook removed it,
  // leave the description untouched rather than guessing at block boundaries.
  if (endMarker === -1) {
    return description;
  }
  const separatorStart = start - OVERVIEW_SEPARATOR.length;
  const regionStart =
    separatorStart >= 0 && description.slice(separatorStart, start) === OVERVIEW_SEPARATOR
      ? separatorStart
      : start;
  const regionEnd = endMarker + OVERVIEW_END_MARKER.length;
  return description.slice(0, regionStart) + description.slice(regionEnd);
}

/** What one server line of an overview claims. */
interface ToolCatalogOverviewLine {
  server: string;
  /** The tool names the line lists, all from this server. */
  listed: readonly string[];
  /** The line ends in ", and more": the server has more tools than it lists. */
  overflowed: boolean;
}

/** A built overview plus what decides whether a later catalog may reuse it. */
export interface ToolCatalogOverview {
  text: string;
  /** The deferred built-ins, sorted: all listed on one line, so any change rebuilds. */
  builtIns: readonly string[];
  /** Every server key of the catalog it was built from, in overview order. */
  servers: readonly string[];
  /** The emitted server lines (servers past the budget have none). */
  lines: readonly ToolCatalogOverviewLine[];
}

/**
 * One workspace's last overview. The overview sits in tool_catalog_search's
 * description, which Anthropic caches as part of the tools prefix, so any
 * change to it rewrites the whole cached history. Remote MCP servers (Notion,
 * linear, Sentry) return slightly different tool lists across refetches, so a
 * workspace keeps its overview while it stays true (see canReuseOverview).
 */
export interface ToolCatalogOverviewMemo {
  current?: ToolCatalogOverview;
}

/** Overview label of the deferred built-ins' line. */
const OVERVIEW_BUILTIN_LABEL = "built-in tools";

function builtInNames(catalog: readonly ToolCatalogEntry[]): string[] {
  return catalog
    .filter((entry) => entry.builtIn === true)
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** MCP catalog tool names grouped by server key, both sorted. */
function groupCatalogByServer(catalog: readonly ToolCatalogEntry[]): Array<[string, string[]]> {
  const byServer = new Map<string, string[]>();
  for (const entry of catalog) {
    if (entry.builtIn === true) continue;
    const server = entry.serverName ?? "other tools";
    const names = byServer.get(server) ?? [];
    names.push(entry.name);
    byServer.set(server, names);
  }
  for (const names of byServer.values()) names.sort((a, b) => a.localeCompare(b));
  return [...byServer.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Build a compact, deterministic index of the deferred catalog grouped by MCP
 * server, e.g. `- github: github_create_issue, …, and more`, after one line
 * that lists every deferred built-in (a short fixed list, so never elided).
 * Only names are listed — descriptions and parameter schemas stay deferred
 * until activation, so the overview solves the "unknown unknowns" discovery
 * problem without reintroducing schema token bloat.
 */
function buildOverview(catalog: readonly ToolCatalogEntry[]): ToolCatalogOverview {
  const builtIns = builtInNames(catalog);
  const servers = groupCatalogByServer(catalog);
  const lines: string[] = [];
  const claims: ToolCatalogOverviewLine[] = [];
  let usedChars = OVERVIEW_HEADER.length + OVERVIEW_END_MARKER.length;
  if (builtIns.length > 0) {
    const line = `- ${OVERVIEW_BUILTIN_LABEL}: ${builtIns.join(", ")}`;
    usedChars += line.length + 1;
    lines.push(line);
  }
  let omittedServers = 0;
  for (const [server, names] of servers) {
    // Once over budget, stop emitting lines and just count omitted servers.
    if (omittedServers > 0) {
      omittedServers += 1;
      continue;
    }
    const label = displayServerLabel(server);
    const shown = names.slice(0, OVERVIEW_MAX_TOOLS_PER_SERVER);
    // No tool counts: a remote server that lists one tool more or less on a
    // refetch would otherwise change the description and break the cache.
    const suffix = names.length > shown.length ? ", and more" : "";
    const line = `- ${label}: ${shown.join(", ")}${suffix}`;
    if (usedChars + line.length + 1 > OVERVIEW_MAX_CHARS) {
      omittedServers = 1;
      continue;
    }
    usedChars += line.length + 1;
    lines.push(line);
    claims.push({ server, listed: shown, overflowed: suffix.length > 0 });
  }
  if (omittedServers > 0) {
    lines.push(
      `- …and ${omittedServers} more server${omittedServers === 1 ? "" : "s"} (use this tool to discover their tools)`
    );
  }
  return {
    text: `${OVERVIEW_HEADER}\n${lines.join("\n")}\n${OVERVIEW_END_MARKER}`,
    builtIns,
    servers: servers.map(([server]) => server),
    lines: claims,
  };
}

/**
 * A previous overview stays valid while none of its claims became false:
 * - the deferred built-ins are unchanged;
 * - the server set is unchanged, so every line's server still exists, the
 *   lines keep their order and labels, and the "…and N more servers" count
 *   (servers minus emitted lines) is the same;
 * - each listed name is still a tool of the same server (an MCP key can move
 *   to another server when two server/tool pairs normalize to one name);
 * - each ", and more" line's server still has more tools than the line lists.
 * Not checked on purpose: a tool added since is not listed, and a line without
 * "and more" whose server grew stays without it. That leaves the overview
 * incomplete, not false, and search still finds the tool (it reads the live
 * catalog); rebuilding would rewrite the prompt cache for no gain.
 */
function canReuseOverview(
  previous: ToolCatalogOverview,
  catalog: readonly ToolCatalogEntry[]
): boolean {
  if (builtInNames(catalog).join() !== previous.builtIns.join()) return false;
  const grouped = groupCatalogByServer(catalog);
  if (grouped.length !== previous.servers.length) return false;
  if (grouped.some(([server], index) => server !== previous.servers[index])) return false;
  const namesByServer = new Map(grouped.map(([server, names]) => [server, new Set(names)]));
  return previous.lines.every((line) => {
    const names = namesByServer.get(line.server);
    assert(names !== undefined, "an overview line's server is in the unchanged server set");
    if (line.overflowed && names.size <= line.listed.length) return false;
    return line.listed.every((name) => names.has(name));
  });
}

function overviewForCatalog(
  catalog: readonly ToolCatalogEntry[],
  memo: ToolCatalogOverviewMemo | undefined
): string {
  assert(catalog.length > 0, "the overview is only built for a non-empty deferred catalog");
  if (memo?.current !== undefined && canReuseOverview(memo.current, catalog)) {
    return memo.current.text;
  }
  const built = buildOverview(catalog);
  if (memo !== undefined) memo.current = built;
  return built.text;
}

/**
 * Post-policy gate: decides whether tool-search deferral is active for this
 * stream and returns the (possibly adjusted) tool record plus the seed state.
 *
 * - An MCP tool name collides with `tool_catalog_search` (e.g. server "tool" + tool
 *   "search" normalize to "tool_catalog_search"): the MCP spread overwrites the
 *   built-in search tool in the merged record, so deferring would leave MCP
 *   tools unreachable with no working search tool ⇒ safe fallback: no state,
 *   tools unchanged — the colliding entry behaves as a normal MCP tool.
 * - PTC enabled (`ptcEnabled`, non-exclusive programmatic tool calling): its
 *   `code_execution` bridge already embeds/exposes MCP tools, bypassing
 *   activeTools ⇒ drop `tool_catalog_search`, no state. MCP tools stay advertised as
 *   without deferral. (Exclusive mode removes MCP tools from the record, so
 *   the empty-catalog branch deactivates it anyway.)
 * - `tool_catalog_search` absent (policy-disabled) ⇒ safe fallback: no state, tools
 *   unchanged: MCP tools stay advertised exactly as with tool search off.
 * - Nothing deferred (all MCP tools policy-disabled / PTC-removed) ⇒ drop
 *   `tool_catalog_search` from the record (a search tool with an empty catalog is
 *   noise) and return no state.
 * - Anthropic prompt caching with MCP definitions smaller than
 *   `NATIVE_TOOL_SEARCH_MIN_DEFERRED_CHARS` ⇒ the MCP tools are advertised,
 *   because searching would cost more than it saves (#5405); only built-ins
 *   are deferred, and with none the result is the same as nothing deferred.
 * - Otherwise ⇒ tools unchanged plus a fresh state with an empty activation
 *   set (callers seed prior-turn activations via
 *   `seedToolSearchActivationsFromMessages`). With Anthropic prompt caching
 *   (`promptCacheActive`) the state is native and deferred tools are marked
 *   `deferLoading` (#5262).
 *
 * The `deferLoading` marker is present exactly on the native deferred set in
 * every returned record, so a rebuild that switches modes (model fallback,
 * assembly hooks) also removes stale markers: a deferred tool without a
 * working search tool would be unreachable.
 */
export function prepareToolSearch(inputs: ToolCatalogInputs): {
  tools: Record<string, Tool>;
  state?: ToolSearchStreamState;
} {
  const prepared = prepareToolSearchRecord(inputs);
  const nativeDeferred =
    prepared.state?.native === true ? prepared.state.deferredToolNames : new Set<string>();
  return { ...prepared, tools: applyDeferLoadingMarkers(prepared.tools, nativeDeferred) };
}

function prepareToolSearchRecord(inputs: ToolCatalogInputs): {
  tools: Record<string, Tool>;
  state?: ToolSearchStreamState;
} {
  // Collision check must run before the empty-catalog branch below: when the
  // record's `tool_catalog_search` entry is actually an MCP tool, dropping it would
  // silently remove a legitimate MCP tool.
  if (inputs.mcpToolNames.includes(TOOL_SEARCH_TOOL_NAME)) {
    return { tools: inputs.tools };
  }
  if (!(TOOL_SEARCH_TOOL_NAME in inputs.tools)) {
    return { tools: inputs.tools };
  }
  // PTC's code_execution embeds ToolBridge TypeScript definitions for every
  // bridged MCP tool in its description and exposes them as callable `mux.*`
  // functions, so activeTools scoping could neither reduce context nor gate
  // access. Deferral would be ineffective and silently bypassable ⇒ drop
  // tool_catalog_search and run without deferral when PTC is enabled.
  // Gated on the actual PTC flag, not record presence: a `code_execution`
  // record entry may be a same-named MCP tool (classified as normal deferred).
  if (inputs.ptcEnabled === true) {
    const { [TOOL_SEARCH_TOOL_NAME]: _removed, ...rest } = inputs.tools;
    return { tools: rest };
  }
  const classification = buildToolCatalog(inputs);
  if (classification.deferredToolNames.size === 0) {
    const { [TOOL_SEARCH_TOOL_NAME]: _removed, ...rest } = inputs.tools;
    return { tools: rest };
  }
  // Advertise the deferred surface area up front: append a compact per-server
  // index of deferred tool names to tool_catalog_search's description so the
  // model knows what capabilities exist to search for ("unknown unknowns"),
  // while full descriptions/schemas stay deferred until activation.
  const overview = overviewForCatalog(classification.catalog, inputs.overviewMemo);
  const searchTool = inputs.tools[TOOL_SEARCH_TOOL_NAME];
  // Strip any overview appended by an earlier prepareToolSearch call: rebuild
  // paths (assembly hooks, model fallback) pass the augmented tool back in, and
  // blindly appending again would send the whole catalog overview twice.
  const baseDescription = stripToolCatalogOverview(
    typeof searchTool.description === "string" ? searchTool.description : ""
  );
  // Object.assign (not spread) keeps the `Tool` union type intact while
  // overriding only the description on a shallow copy.
  const augmentedSearchTool: Tool = Object.assign({}, searchTool, {
    description: baseDescription.length > 0 ? `${baseDescription}\n\n${overview}` : overview,
  });
  return {
    tools: { ...inputs.tools, [TOOL_SEARCH_TOOL_NAME]: augmentedSearchTool },
    state: {
      ...classification,
      activatedToolNames: new Set<string>(),
      // Scoped activeTools would rewrite the cached prefix after every search
      // (#5250): 1.6-3.2x the cost of advertising every tool on Opus 5.5 with
      // 42 MCP tools.
      native: inputs.promptCacheActive === true,
    },
  };
}

/** Also accepts serialized request tools, whose shape is unchecked. */
export function isDeferLoadingTool(tool: { providerOptions?: unknown }): boolean {
  return (
    isPlainRecord(tool.providerOptions) &&
    isPlainRecord(tool.providerOptions.anthropic) &&
    tool.providerOptions.anthropic.deferLoading === true
  );
}

export function collectDeferLoadingToolNames(tools: Record<string, Tool>): Set<string> {
  return new Set(Object.keys(tools).filter((name) => isDeferLoadingTool(tools[name])));
}

function withDeferLoading(tool: Tool, deferLoading: boolean): Tool {
  const providerOptions = tool.providerOptions ?? {};
  const { deferLoading: _previous, ...anthropic } = providerOptions.anthropic ?? {};
  const { anthropic: _anthropic, ...otherProviders } = providerOptions;
  const nextAnthropic = deferLoading ? { ...anthropic, deferLoading: true } : anthropic;
  const nextProviderOptions =
    Object.keys(nextAnthropic).length > 0
      ? { ...otherProviders, anthropic: nextAnthropic }
      : otherProviders;
  // Descriptor-preserving clone keeps execute, toModelOutput, and wrapper
  // symbol markers; the record's tools are shared and must not be mutated.
  const clone = cloneToolPreservingDescriptors(tool);
  if (Object.keys(nextProviderOptions).length === 0) {
    Reflect.deleteProperty(clone, "providerOptions");
    return clone;
  }
  Object.defineProperty(clone, "providerOptions", {
    value: nextProviderOptions,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return clone;
}

/**
 * Returns a record where exactly `deferredToolNames` carry the deferLoading
 * marker, preserving the key order (#5252) and returning the input record
 * itself when nothing changes.
 */
function applyDeferLoadingMarkers(
  tools: Record<string, Tool>,
  deferredToolNames: ReadonlySet<string>
): Record<string, Tool> {
  let changed = false;
  const next: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const shouldDefer = deferredToolNames.has(name);
    if (isDeferLoadingTool(tool) === shouldDefer) {
      next[name] = tool;
      continue;
    }
    changed = true;
    next[name] = withDeferLoading(tool, shouldDefer);
  }
  return changed ? next : tools;
}

/**
 * Model-fallback rebuild: re-run classification against the fallback model's
 * re-assembled tool record, mutating the existing state object IN PLACE
 * (StreamManager's request holds a reference to it). The activation set is
 * intersected with the new deferred set. When the fallback record no longer
 * supports deferral, the state deactivates (empty deferred set ⇒
 * computeActiveToolNames returns undefined ⇒ no activeTools scoping) and
 * `tool_catalog_search` is removed from the returned record.
 */
export function rebuildToolSearchState(
  state: ToolSearchStreamState,
  inputs: ToolCatalogInputs
): { tools: Record<string, Tool> } {
  const prepared = prepareToolSearch(inputs);
  if (prepared.state === undefined) {
    state.catalog = [];
    state.deferredToolNames = new Set();
    state.allToolNames = Object.keys(prepared.tools);
    state.activatedToolNames = new Set();
    state.native = false;
    return { tools: prepared.tools };
  }
  state.catalog = prepared.state.catalog;
  state.deferredToolNames = prepared.state.deferredToolNames;
  state.allToolNames = prepared.state.allToolNames;
  state.native = prepared.state.native;
  state.activatedToolNames = new Set(
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
    [...state.activatedToolNames].filter((name) => prepared.state!.deferredToolNames.has(name))
  );
  return { tools: prepared.tools };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

export interface ToolSearchMatch {
  name: string;
  description: string;
  /** Bounded display label of the originating MCP server, when known. */
  serverName?: string;
}

/**
 * Deterministic ranking over name + description + parameter text.
 * Simple substring + token-overlap scoring (no external deps, no BM25):
 * name hits weigh highest, then description, then params. Zero-score entries
 * are dropped; ties break lexicographically by name.
 */
export function searchToolCatalog(
  catalog: readonly ToolCatalogEntry[],
  query: string,
  limit?: number | null
): ToolSearchMatch[] {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    return [];
  }
  const effectiveLimit = Math.min(
    Math.max(limit ?? TOOL_SEARCH_DEFAULT_LIMIT, 1),
    TOOL_SEARCH_MAX_LIMIT
  );

  // Server tokens come from the bounded display label — the exact string the
  // overview advertises — so copying the visible label into a query scores as
  // expected even when the raw name exceeds the label clamp. Tokenizing the
  // label (never the raw, unbounded config key) also bounds per-search work,
  // and the cache computes it once per distinct server instead of per tool.
  const serverTokensCache = new Map<string, Set<string>>();
  const serverTokensFor = (server: string): Set<string> => {
    let tokens = serverTokensCache.get(server);
    if (tokens === undefined) {
      tokens = new Set(tokenize(displayServerLabel(server)));
      serverTokensCache.set(server, tokens);
    }
    return tokens;
  };

  const scored: Array<{ entry: ToolCatalogEntry; score: number }> = [];
  for (const entry of catalog) {
    const nameLower = entry.name.toLowerCase();
    const nameTokens = new Set(tokenize(entry.name));
    const descriptionTokens = new Set(tokenize(entry.description));
    const paramTokens = new Set(tokenize(entry.paramText));
    // Server-name matches rank between name and description hits so a query
    // like "github" surfaces that server's tools even when normalization
    // changed the tool-name prefix.
    const serverTokens =
      entry.serverName !== undefined ? serverTokensFor(entry.serverName) : new Set<string>();

    let score = 0;
    for (const token of queryTokens) {
      if (nameTokens.has(token)) {
        score += 8;
      } else if (nameLower.includes(token)) {
        score += 5;
      }
      if (serverTokens.has(token)) {
        score += 3;
      }
      if (descriptionTokens.has(token)) {
        score += 2;
      }
      if (paramTokens.has(token)) {
        score += 1;
      }
    }
    if (score > 0) {
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, effectiveLimit).map(({ entry }) => toToolSearchMatch(entry));
}

function toToolSearchMatch(entry: ToolCatalogEntry): ToolSearchMatch {
  return {
    name: entry.name,
    description: entry.description,
    // Display label, not the raw name: an unbounded server-map key repeated
    // across up to 25 matches could inflate the result past provider limits.
    ...(entry.serverName !== undefined ? { serverName: displayServerLabel(entry.serverName) } : {}),
  };
}

export const TOOL_SEARCH_DISCOVERY_NOTE =
  "No tools were loaded: a matched definition exceeds the auto-load size cap. " +
  "To load a tool (any size), search again with its exact name as the entire query; " +
  "narrow the keywords to load only the smaller candidates.";

/**
 * Resolve one tool_catalog_search query against the deferred catalog.
 *
 * Two paths (documented in the tool description):
 * - Exact lookup: a query that is exactly one catalog tool's name (trimmed,
 *   case-insensitive) returns and loads just that tool, any size, skipping
 *   fuzzy ranking. This is the escape hatch the discovery note points at; it
 *   cannot be re-guarded, so a discovery result never loops.
 * - Keyword search: ranking unchanged. When any ranked match's definition
 *   exceeds TOOL_SEARCH_MAX_AUTOLOAD_DEFINITION_CHARS, nothing is loaded
 *   (`matches` stays empty, so activation, native tool_reference output, and
 *   restart replay all skip it by construction) and every ranked candidate is
 *   listed with its approximate token size instead — explicit discovery, never
 *   a silent skip or a partial load the model cannot see in native mode
 *   (a tool_result cannot mix tool_reference blocks with text).
 */
export function resolveToolSearchQuery(
  catalog: readonly ToolCatalogEntry[],
  query: string,
  limit?: number | null
): { query: string; matches: ToolSearchMatch[]; discovery?: ToolSearchToolResult["discovery"] } {
  const trimmed = query.trim().toLowerCase();
  const exact = catalog.find((entry) => entry.name.toLowerCase() === trimmed);
  if (exact !== undefined) {
    return { query, matches: [toToolSearchMatch(exact)] };
  }
  const matches = searchToolCatalog(catalog, query, limit);
  const definitionChars = new Map(catalog.map((entry) => [entry.name, entry.definitionChars ?? 0]));
  const isOversized = (name: string) =>
    (definitionChars.get(name) ?? 0) > TOOL_SEARCH_MAX_AUTOLOAD_DEFINITION_CHARS;
  if (!matches.some((match) => isOversized(match.name))) {
    return { query, matches };
  }
  return {
    query,
    matches: [],
    discovery: {
      candidates: matches.map((match) => ({
        name: match.name,
        ...(match.serverName !== undefined ? { serverName: match.serverName } : {}),
        approxTokens: Math.round(
          (definitionChars.get(match.name) ?? 0) / TOOL_SEARCH_WIRE_CHARS_PER_TOKEN
        ),
        ...(isOversized(match.name) ? { oversized: true as const } : {}),
      })),
      note: TOOL_SEARCH_DISCOVERY_NOTE,
    },
  };
}

/** Read `matches[].name` strings from a defensively-parsed tool_catalog_search result value. */
function collectMatchNames(value: unknown, into: Set<string>): void {
  if (!isPlainRecord(value) || !Array.isArray(value.matches)) {
    return;
  }
  for (const match of value.matches) {
    if (isPlainRecord(match) && typeof match.name === "string" && match.name.length > 0) {
      into.add(match.name);
    }
  }
}

/** Decode a tool_catalog_search output in any persisted encoding. */
function decodeToolSearchOutput(output: unknown): unknown {
  if (isPlainRecord(output) && output.type === "json") {
    return output.value;
  }
  if (isPlainRecord(output) && output.type === "text" && typeof output.value === "string") {
    try {
      return JSON.parse(output.value);
    } catch {
      return undefined;
    }
  }
  return output;
}

function collectMatchNamesFromOutput(output: unknown, into: Set<string>): void {
  collectMatchNames(decodeToolSearchOutput(output), into);
}

function isMuxToolSearchOutput(output: unknown): boolean {
  const value = decodeToolSearchOutput(output);
  return (
    isPlainRecord(value) &&
    typeof value.query === "string" &&
    Array.isArray(value.matches) &&
    value.matches.every(
      (match) =>
        isPlainRecord(match) &&
        typeof match.name === "string" &&
        typeof match.description === "string"
    ) &&
    typeof value.totalDeferred === "number"
  );
}

function renameLegacyToolSearchCallPart(part: ToolCallPart): ToolCallPart {
  return part.toolName === LEGACY_TOOL_SEARCH_TOOL_NAME
    ? { ...part, toolName: TOOL_SEARCH_TOOL_NAME }
    : part;
}

function renameLegacyToolSearchResultPart(part: ToolResultPart): ToolResultPart {
  return part.toolName === LEGACY_TOOL_SEARCH_TOOL_NAME
    ? { ...part, toolName: TOOL_SEARCH_TOOL_NAME }
    : part;
}

/**
 * Scan conversation history for prior `tool_catalog_search` tool results and return
 * the tool names they matched, so tools discovered in earlier turns (or
 * before a mid-turn stream retry) re-activate without a new search. Accepts
 * both provider-shaped ModelMessages (tool-result parts, `{type:"json"}` /
 * `{type:"text"}` output encodings plus raw result objects) and XumMessages
 * (dynamic-tool parts with raw outputs) — aiService seeds from XumMessages
 * because the agent-transition sentinel is computed before the Xum→Model
 * conversion runs. Callers intersect the result with the current deferred set.
 */
export function extractPreActivatedToolNames(
  messages: ReadonlyArray<ModelMessage | MuxMessage>
): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if ("parts" in message && Array.isArray(message.parts)) {
      for (const part of message.parts) {
        if (
          part.type === "dynamic-tool" &&
          isMuxToolSearchName(part.toolName) &&
          part.state === "output-available"
        ) {
          collectMatchNamesFromOutput(part.output, names);
        }
      }
      continue;
    }
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (part.type !== "tool-result" || !isMuxToolSearchName(part.toolName)) {
        continue;
      }
      collectMatchNamesFromOutput(part.output, names);
    }
  }
  return names;
}

/**
 * AI SDK 7 reserves the legacy `tool_search` name for OpenAI's native tool.
 * Rewrite only completed historical Xum search calls, request-only, so old
 * workspaces remain usable without relabeling unrelated MCP tools.
 */
export function normalizeLegacyToolSearchMessages(messages: ModelMessage[]): ModelMessage[] {
  const legacyCallIds = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (
        part.type === "tool-result" &&
        part.toolName === LEGACY_TOOL_SEARCH_TOOL_NAME &&
        isMuxToolSearchOutput(part.output)
      ) {
        legacyCallIds.add(part.toolCallId);
      }
    }
  }

  if (legacyCallIds.size === 0) {
    return messages;
  }

  return messages.map((message) => {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const content: Exclude<AssistantModelMessage["content"], string> = message.content.map(
        (part) => {
          if (!legacyCallIds.has("toolCallId" in part ? part.toolCallId : "")) {
            return part;
          }
          if (part.type === "tool-call") {
            return renameLegacyToolSearchCallPart(part);
          }
          if (part.type === "tool-result") {
            return renameLegacyToolSearchResultPart(part);
          }
          return part;
        }
      );
      const normalizedMessage: AssistantModelMessage = { ...message, content };
      return normalizedMessage;
    }

    if (message.role === "tool") {
      const content: ToolModelMessage["content"] = message.content.map((part) => {
        if (part.type === "tool-result" && legacyCallIds.has(part.toolCallId)) {
          return renameLegacyToolSearchResultPart(part);
        }
        return part;
      });
      const normalizedMessage: ToolModelMessage = { ...message, content };
      return normalizedMessage;
    }

    return message;
  });
}

type ToolResultOutput = ToolResultPart["output"];

/**
 * Model-facing form of a tool_catalog_search result in native mode, shared by
 * `toModelOutput` and the history replay so both send identical bytes.
 * Anthropic 400s on a `tool_reference` to a tool absent from `tools` and on a
 * tool_result mixing references with text, so references are filtered to the
 * deferred set and a result without any is plain text instead.
 */
export function buildToolSearchModelOutput(
  value: unknown,
  deferredToolNames: ReadonlySet<string>
): ToolResultOutput {
  const matched = new Set<string>();
  collectMatchNames(value, matched);
  const referenced = [...matched].filter((name) => deferredToolNames.has(name));
  if (referenced.length === 0) {
    return { type: "text", value: JSON.stringify(value) };
  }
  return {
    type: "content",
    value: referenced.map((toolName) => ({
      type: "custom" as const,
      providerOptions: { anthropic: { type: "tool-reference", toolName } },
    })),
  };
}

/**
 * Native mode: rewrite replayed tool_catalog_search results (persisted as the
 * raw result, so they arrive JSON-encoded) into the `toModelOutput` form the
 * same turn sent, keeping the cached transcript prefix byte-identical.
 */
export function applyNativeToolSearchReplay(
  messages: ModelMessage[],
  deferredToolNames: ReadonlySet<string>
): ModelMessage[] {
  if (deferredToolNames.size === 0) {
    return messages;
  }
  return messages.map((message) => {
    if (message.role !== "tool") {
      return message;
    }
    let changed = false;
    const content: ToolModelMessage["content"] = message.content.map((part) => {
      if (
        part.type !== "tool-result" ||
        part.toolName !== TOOL_SEARCH_TOOL_NAME ||
        !isMuxToolSearchOutput(part.output)
      ) {
        return part;
      }
      changed = true;
      return {
        ...part,
        output: buildToolSearchModelOutput(decodeToolSearchOutput(part.output), deferredToolNames),
      };
    });
    return changed ? { ...message, content } : message;
  });
}

/**
 * Seed the activation set from prior tool_catalog_search results found in the
 * stream's input messages, intersected with the current deferred set.
 */
export function seedToolSearchActivationsFromMessages(
  state: ToolSearchStreamState,
  messages: ReadonlyArray<ModelMessage | MuxMessage>
): void {
  for (const name of extractPreActivatedToolNames(messages)) {
    if (state.deferredToolNames.has(name)) {
      state.activatedToolNames.add(name);
    }
  }
}

/**
 * Compute the per-step `activeTools` list for streamText's prepareStep.
 * Returns undefined when the feature is inactive (no state, or deactivated by
 * a fallback rebuild) so the caller returns exactly what it returns today, and
 * in native mode, where every tool stays in the request (#5262).
 */
export function computeActiveToolNames(
  state: ToolSearchStreamState | undefined
): string[] | undefined {
  return state?.native === true ? undefined : computeLoadedToolNames(state);
}

/**
 * Tools whose definitions occupy model context: core tools plus activated
 * deferred tools, in both modes. For context-budget accounting and the
 * agent-transition tool list; native deferred tools are sent but not loaded
 * until referenced.
 */
export function computeLoadedToolNames(
  state: ToolSearchStreamState | undefined
): string[] | undefined {
  if (state === undefined || state.deferredToolNames.size === 0) {
    return undefined;
  }
  return state.allToolNames.filter(
    (name) => !state.deferredToolNames.has(name) || state.activatedToolNames.has(name)
  );
}

/**
 * Context-budget variant of computeLoadedToolNames. A native deferred tool is
 * loaded only by a tool_reference in the transcript, and a compacted prefix can
 * drop the result that loaded an activated tool, so count the references the
 * request's messages actually carry.
 */
export function computeContextLoadedToolNames(
  state: ToolSearchStreamState | undefined,
  messages: readonly ModelMessage[]
): string[] | undefined {
  if (state?.native !== true || state.deferredToolNames.size === 0) {
    return computeLoadedToolNames(state);
  }
  const referenced = countToolReferences(messages);
  return state.allToolNames.filter(
    (name) => !state.deferredToolNames.has(name) || referenced.has(name)
  );
}

/**
 * Occurrences of each native `tool_reference` block in `messages`, by tool name.
 * Anthropic expands every reference into the full tool definition, repeats
 * included (#5413), so context-budget accounting charges per occurrence.
 * Accepts unknown messages because the budget estimator sees the wire payload.
 */
export function countToolReferences(messages: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (!isPlainRecord(message) || message.role !== "tool" || !Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content as unknown[]) {
      const output = isPlainRecord(part) && part.type === "tool-result" ? part.output : undefined;
      if (!isPlainRecord(output) || output.type !== "content" || !Array.isArray(output.value)) {
        continue;
      }
      for (const item of output.value as unknown[]) {
        const name = nativeToolReferenceName(item);
        if (name !== undefined) {
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
    }
  }
  return counts;
}

/** Tool name of a native `tool_reference` content item, undefined for anything else. */
function nativeToolReferenceName(item: unknown): string | undefined {
  const providerOptions =
    isPlainRecord(item) && item.type === "custom" ? item.providerOptions : undefined;
  const anthropic = isPlainRecord(providerOptions) ? providerOptions.anthropic : undefined;
  return isPlainRecord(anthropic) &&
    anthropic.type === "tool-reference" &&
    typeof anthropic.toolName === "string"
    ? anthropic.toolName
    : undefined;
}

/**
 * Request-only projection that drops a native `tool_reference` whose tool an
 * earlier result in the same request already references: Anthropic expands
 * every occurrence into the full definition, repeats included (#5413), so a
 * repeat only re-pays the schema. Decided purely from the references present
 * in `messages`, in transcript order — persisted results keep their raw
 * matches, and a compacted prefix that dropped the first referencing result
 * lets a later result reference the tool again. A result left with no
 * references becomes a deterministic text result (Anthropic rejects an empty
 * content list). Untouched messages keep their identity, and appending
 * messages never changes the projection of an earlier prefix, so exact-append
 * budget anchors and the cached transcript prefix stay intact. Applied
 * wherever final per-request messages are produced (history pipeline and
 * per-step transforms), keeping live and replayed requests byte-identical.
 */
export function dedupeNativeToolReferences(messages: ModelMessage[]): ModelMessage[] {
  const seen = new Set<string>();
  let anyChanged = false;
  const deduped = messages.map((message) => {
    if (message.role !== "tool") {
      return message;
    }
    let changed = false;
    const content: ToolModelMessage["content"] = message.content.map((part) => {
      if (
        part.type !== "tool-result" ||
        !isMuxToolSearchName(part.toolName) ||
        part.output.type !== "content"
      ) {
        return part;
      }
      const kept: typeof part.output.value = [];
      const dropped: string[] = [];
      for (const item of part.output.value) {
        const name = nativeToolReferenceName(item);
        if (name !== undefined && seen.has(name)) {
          dropped.push(name);
          continue;
        }
        if (name !== undefined) {
          seen.add(name);
        }
        kept.push(item);
      }
      if (dropped.length === 0) {
        return part;
      }
      changed = true;
      const output: ToolResultOutput =
        kept.length > 0
          ? { type: "content", value: kept }
          : { type: "text", value: `All matched tools are already loaded: ${dropped.join(", ")}` };
      // The projection must stay invertible: the AI SDK carries returned
      // (projected) messages into later steps and across fallback restarts,
      // and a prefix swap can drop the occurrence the projection kept, so the
      // swap path restores the raw output from this stash
      // (unprojectNativeToolReferences). Adapters serialize only their own
      // providerOptions namespace, so `mux` never reaches the wire. Stored as
      // a JSON string because the output union is not typed as a JSONValue; a
      // re-projection of an already-projected part keeps the original stash.
      return {
        ...part,
        output,
        providerOptions: {
          ...part.providerOptions,
          mux: {
            rawToolSearchOutput: stashedRawToolSearchJson(part) ?? JSON.stringify(part.output),
          },
        },
      };
    });
    if (!changed) {
      return message;
    }
    anyChanged = true;
    return { ...message, content };
  });
  return anyChanged ? deduped : messages;
}

/** Serialized raw output stashed on a projected tool-search result, undefined otherwise. */
function stashedRawToolSearchJson(part: ToolResultPart): string | undefined {
  const mux = isPlainRecord(part.providerOptions) ? part.providerOptions.mux : undefined;
  const raw = isPlainRecord(mux) ? mux.rawToolSearchOutput : undefined;
  return typeof raw === "string" ? raw : undefined;
}

/** Validated raw output parsed from the stash, undefined for anything malformed. */
function stashedRawToolSearchOutput(part: ToolResultPart): ToolResultOutput | undefined {
  const json = stashedRawToolSearchJson(part);
  if (json === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return isPlainRecord(parsed) && parsed.type === "content" && Array.isArray(parsed.value)
      ? (parsed as ToolResultOutput)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Inverse of the dedupe projection: restore each projected result's stashed
 * raw output so a prefix swap re-decides every reference against the swapped
 * transcript (dedupeNativeToolReferences then re-projects whatever is still a
 * repeat). Applied only to in-memory step arrays mux itself produced: the
 * stash never reaches disk or the wire, and persisted results replay as raw
 * matches, so crafted history cannot inject references through this path.
 */
export function unprojectNativeToolReferences(messages: ModelMessage[]): ModelMessage[] {
  let anyChanged = false;
  const restored = messages.map((message) => {
    if (message.role !== "tool") {
      return message;
    }
    let changed = false;
    const content: ToolModelMessage["content"] = message.content.map((part) => {
      if (part.type !== "tool-result" || !isMuxToolSearchName(part.toolName)) {
        return part;
      }
      const raw = stashedRawToolSearchOutput(part);
      if (raw === undefined) {
        return part;
      }
      changed = true;
      const { mux: _stash, ...remaining } = part.providerOptions ?? {};
      if (Object.keys(remaining).length > 0) {
        return { ...part, output: raw, providerOptions: remaining };
      }
      // Omit an emptied providerOptions entirely so the round trip is byte-exact.
      const { providerOptions: _omitted, ...bare } = part;
      return { ...bare, output: raw };
    });
    if (!changed) {
      return message;
    }
    anyChanged = true;
    return { ...message, content };
  });
  return anyChanged ? restored : messages;
}
