import YAML from "yaml";
import {
  MEMORY_SOURCES_MAX_PER_FILE,
  MEMORY_SOURCE_WORKSPACE_ID_MAX_CHARS,
} from "@/common/constants/memory";
import { FRONTMATTER_PATTERN } from "@/common/utils/markdownFrontmatter";

/**
 * Transcript citations of a memory file: memory as a view over the transcript log. A fact can
 * name the transcript rows it came from, so the dream can check it against them and newer rows.
 *
 * A file keeps them in one frontmatter line, a YAML flow list beside `description:`:
 *
 *     sources: [a9109145ea:12, a9109145ea:40]
 *
 * The line is plain YAML, so a build that does not know the field still reads `description:`, and
 * keeps the line on every edit that does not touch it (memory edits are textual). Only the newest
 * MEMORY_SOURCES_MAX_PER_FILE citations are kept: the last cited win.
 */
export interface MemorySource {
  workspaceId: string;
  /** The row's history sequence: an `[id: N]` marker, or a session_history project item_id. */
  itemId: string;
}

/** The prefix that names the caller's own transcript at write time (`self:12`). */
const SELF_PREFIX = "self";
const QUOTE_MAX_CHARS = 80;
// A leading alphanumeric and no colon, comma, bracket or space: a plain YAML scalar in a flow list.
const SOURCE_PATTERN = new RegExp(
  `^([A-Za-z0-9][A-Za-z0-9._-]{0,${MEMORY_SOURCE_WORKSPACE_ID_MAX_CHARS - 1}}):(\\d{1,15})$`
);
const SOURCES_KEY_LINE = /^sources\s*:/;
// Lines that continue a top-level key: indented text or block-list items.
const CONTINUATION_LINE = /^(\s|-)/;

/** `<workspaceId>:<itemId>`, or null for any other text. Item ids drop leading zeros. */
export function parseMemorySource(raw: string): MemorySource | null {
  const match = SOURCE_PATTERN.exec(raw.trim());
  return match ? { workspaceId: match[1], itemId: String(Number(match[2])) } : null;
}

export function formatMemorySource(source: MemorySource): string {
  return `${source.workspaceId}:${source.itemId}`;
}

/**
 * The entries of `content`'s frontmatter `sources` list as text; [] when it has none. YAML reads an
 * entry such as `7` as a number, which no citation is, so its JSON text stands for it.
 */
function sourceEntries(content: string): string[] {
  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = YAML.parse(match[1]);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const value = (parsed as Record<string, unknown>).sources;
  if (!Array.isArray(value)) return [];
  return value.map((entry: unknown) => (typeof entry === "string" ? entry : JSON.stringify(entry)));
}

/** The well-formed citations of `content`'s frontmatter, in file order; [] when there are none. */
export function readMemorySources(content: string): MemorySource[] {
  const sources = sourceEntries(content).flatMap((entry) => {
    const source = parseMemorySource(entry);
    return source ? [source] : [];
  });
  return mergeMemorySources([], sources);
}

/**
 * `existing` then `added`, each citation once at its last position, cut to the newest
 * MEMORY_SOURCES_MAX_PER_FILE. Citing a source again makes it the newest.
 */
export function mergeMemorySources(
  existing: readonly MemorySource[],
  added: readonly MemorySource[]
): MemorySource[] {
  const byKey = new Map<string, MemorySource>();
  for (const source of [...existing, ...added]) {
    const key = formatMemorySource(source);
    byKey.delete(key);
    byKey.set(key, source);
  }
  return [...byKey.values()].slice(-MEMORY_SOURCES_MAX_PER_FILE);
}

/** Where to put the `sources:` line in frontmatter `yaml`: replace `[start, end)` with `text`. */
interface SourcesEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * The edit that sets `line` in frontmatter `yaml` that parses as a mapping: it replaces the
 * `sources` key and its value, or adds the key inside a flow mapping (`{description: d}`), whose
 * closing brace a line after the YAML would land outside. Null for a block mapping without the key
 * (the line ends the frontmatter) and for YAML that does not parse.
 */
function sourcesEdit(yaml: string, line: string): SourcesEdit | null {
  const doc = YAML.parseDocument(yaml);
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return null;
  const pair = doc.contents.items.find(
    (item) => YAML.isScalar(item.key) && item.key.value === "sources"
  );
  if (pair && YAML.isScalar(pair.key)) return replacePairEdit(yaml, pair.key, pair.value, line);
  return doc.contents.flow ? flowInsertEdit(yaml, doc.contents.range, line) : null;
}

/**
 * The span from the `sources` key to its value's last character, so a multi-line flow list ends
 * at its `]` wherever that stands. A block list's range takes in the newline after its last item,
 * and an empty value's range the space before a comment (`sources: # note`): the file keeps both.
 */
function replacePairEdit(
  yaml: string,
  key: YAML.Scalar,
  value: unknown,
  line: string
): SourcesEdit | null {
  if (!key.range) return null;
  const start = key.range[0];
  const end = YAML.isNode(value) && value.range ? value.range[1] : key.range[1];
  return { start, end: start + yaml.slice(start, end).trimEnd().length, text: line };
}

/** The `sources` pair added as a flow mapping's last entry, before its closing brace. */
function flowInsertEdit(
  yaml: string,
  range: YAML.Range | null | undefined,
  line: string
): SourcesEdit | null {
  const close = range ? yaml.lastIndexOf("}", range[1]) : -1;
  if (close === -1) return null;
  const at = yaml.slice(0, close).trimEnd().length;
  const previous = yaml[at - 1];
  const separator = previous === "{" ? "" : previous === "," ? " " : ", ";
  return { start: at, end: at, text: `${separator}${line}` };
}

/**
 * `content` with its `sources:` line set to `sources`. The line replaces an existing `sources` key
 * (a hand-written block or multi-line flow list included) where it stands, joins a flow mapping
 * before its closing brace, or ends the frontmatter; a file without frontmatter gets one. Every
 * other byte stays as it was.
 */
function withSourcesLine(content: string, sources: readonly MemorySource[]): string {
  const line = `sources: [${sources.map(formatMemorySource).join(", ")}]`;
  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) return `---\n${line}\n---\n${content}`;
  const eol = match[0].includes("\r\n") ? "\r\n" : "\n";
  const yamlStart = content.indexOf("\n") + 1;
  const yamlEnd = yamlStart + match[1].length;
  const edit = sourcesEdit(match[1], line);
  if (edit) {
    return `${content.slice(0, yamlStart + edit.start)}${edit.text}${content.slice(yamlStart + edit.end)}`;
  }
  // Frontmatter YAML cannot parse: replace the key's line and its indented continuation lines.
  const lines = match[1].split(/\r?\n/);
  const at = lines.findIndex((candidate) => SOURCES_KEY_LINE.test(candidate));
  if (at === -1) {
    lines.push(line);
  } else {
    let end = at + 1;
    while (end < lines.length && CONTINUATION_LINE.test(lines[end])) end++;
    lines.splice(at, end - at, line);
  }
  return `${content.slice(0, yamlStart)}${lines.join(eol)}${content.slice(yamlEnd)}`;
}

export type SourceResolution = { ok: true; sources: MemorySource[] } | { ok: false; error: string };

/**
 * A writer's check of the citations it adds, given as the `sources` input takes them: the
 * interactive tool's resolveSourceInput, the dream's rows read this run. It resolves `self:`.
 */
export type SourceCheck = (raw: readonly string[]) => SourceResolution;

/** The check of a writer that cannot check a citation (harvest, refine): it can add none. */
export const refuseAddedSources: SourceCheck = () => ({
  ok: false,
  error:
    "This write cannot add transcript citations: leave sources out and add no entry to a sources: line (removing one is fine).",
});

/** A list entry as a comparable key: its citation when well formed, else what was written. */
function entryKey(entry: string): string {
  const source = parseMemorySource(entry);
  return source ? formatMemorySource(source) : entry.trim();
}

/**
 * The file a write leaves, with every citation it adds checked: each `sources:` entry `edited`
 * holds that `previous` did not, then each of `input` (the tool's `sources`), must pass `check`.
 * The added ones are written as `check` resolved them, after the citations carried over, so the
 * line names the caller for `self:`. An edit that adds none keeps its text as it is, so removing
 * a citation through text is always allowed.
 */
export function checkWriteSources(
  previous: string,
  edited: string,
  input: readonly string[] | null | undefined,
  check: SourceCheck
): { ok: true; content: string } | { ok: false; error: string } {
  const before = new Set(sourceEntries(previous).map(entryKey));
  const added = sourceEntries(edited).filter((entry) => !before.has(entryKey(entry)));
  const raw = [...added, ...(input ?? [])];
  if (raw.length === 0) return { ok: true, content: edited };
  const resolved = check(raw);
  if (!resolved.ok) return resolved;
  const kept = readMemorySources(edited).filter((source) => before.has(formatMemorySource(source)));
  return { ok: true, content: withSourcesLine(edited, mergeMemorySources(kept, resolved.sources)) };
}

const quoted = (raw: string): string =>
  JSON.stringify(raw.length > QUOTE_MAX_CHARS ? `${raw.slice(0, QUOTE_MAX_CHARS)}…` : raw);

interface SourceCaller {
  workspaceId: string | undefined;
  readableWorkspaceIds: () => ReadonlySet<string> | null;
}

/** One `sources` entry as a citation, `self:<n>` naming `selfId`; null when malformed. */
function parseSourceEntry(entry: string, selfId: string | undefined): MemorySource | null {
  const trimmed = entry.trim();
  const self = selfId !== undefined && selfId !== "" && trimmed.startsWith(`${SELF_PREFIX}:`);
  return parseMemorySource(self ? `${selfId}${trimmed.slice(SELF_PREFIX.length)}` : trimmed);
}

/** The first citation of another workspace that the caller may not read. */
function firstUnreadable(
  sources: readonly MemorySource[],
  caller: SourceCaller
): MemorySource | undefined {
  const foreign = sources.filter((source) => source.workspaceId !== caller.workspaceId);
  if (foreign.length === 0) return undefined;
  const readable = caller.readableWorkspaceIds();
  return foreign.find((source) => readable?.has(source.workspaceId) !== true);
}

/**
 * The memory tool's `sources` input as citations, or the error the caller returns. `self:<n>`
 * names the caller's own transcript; any other workspace must be one the caller may read
 * (`readableWorkspaceIds`, asked only when one is cited; null when the caller has no project
 * history). Format and count are checked first, so a bad entry never reaches the scope lookup.
 */
export function resolveSourceInput(raw: readonly string[], caller: SourceCaller): SourceResolution {
  if (raw.length > MEMORY_SOURCES_MAX_PER_FILE) {
    return { ok: false, error: `sources takes at most ${MEMORY_SOURCES_MAX_PER_FILE} entries.` };
  }
  const sources: MemorySource[] = [];
  for (const entry of raw) {
    const source = parseSourceEntry(entry, caller.workspaceId);
    if (source == null) {
      return {
        ok: false,
        error: `sources entry ${quoted(entry)} is not <workspaceId>:<itemId> or self:<itemId>; itemId is a transcript history sequence number (an [id: N] marker, or an item_id from session_history scope "project").`,
      };
    }
    sources.push(source);
  }
  const outside = firstUnreadable(sources, caller);
  if (outside !== undefined) {
    return {
      ok: false,
      error: `sources entry ${quoted(formatMemorySource(outside))} names a workspace whose history this agent cannot read; cite this chat's rows as self:<itemId>, or rows from a session_history scope "project" result.`,
    };
  }
  return { ok: true, sources };
}
