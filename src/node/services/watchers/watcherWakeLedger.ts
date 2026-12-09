import { createHash, randomUUID } from "node:crypto";

import type { BackgroundHandle } from "@/node/runtime/Runtime";
import { cutLine, lineHead } from "@/node/services/monitorLineCut";
import { stripAnsiControlChars } from "@/node/utils/ansi";

import { compileWatcherFilter, WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";
import { iso } from "./watcherRunPolicy";
import type {
  WatcherRecord,
  WatcherSpec,
  WatcherStatus,
  WatcherWake,
  WatchersFile,
} from "./watcherStore";

/** A scheduled check's matched lines are read from the tail of its output. */
const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
const MAX_WAKE_LINES = 50;
/** The owed lines a busy workspace keeps across all its watchers. */
const MAX_OWED_LINES = 200;
/**
 * The owed line text a busy workspace keeps across all its watchers: every owed wake goes into
 * one turn's prompt, and MAX_OWED_LINES lines of WATCHER_FILTER_LINE_MAX_CHARS each would be far
 * more than a turn should carry.
 */
const MAX_OWED_LINE_CHARS = 32 * 1024;
const DAY_MS = 24 * 3600 * 1000;

function wakeLines(lines: readonly string[]): { lines: string[]; dropped: number } {
  const kept = lines
    .slice(-MAX_WAKE_LINES)
    .map((line) => cutLine(line, WATCHER_FILTER_LINE_MAX_CHARS));
  return { lines: kept, dropped: lines.length - kept.length };
}

/**
 * The owed match wake a new match of this run merges into: one of the same watcher and run
 * (so earlier lines keep their run) that no delivery in flight offers.
 */
function owedMatchIndex(
  wakes: readonly WatcherWake[],
  record: WatcherRecord,
  offered: ReadonlySet<string>
): number {
  return wakes.findIndex(
    (wake) =>
      wake.kind === "match" &&
      wake.watcher === record.name &&
      wake.run === record.status.generation &&
      !offered.has(wake.id)
  );
}

interface OwedTotals {
  lines: number;
  chars: number;
}

function owedTotals(wakes: readonly WatcherWake[]): OwedTotals {
  const lines = wakes.flatMap((wake) => wake.lines);
  return { lines: lines.length, chars: lines.reduce((total, line) => total + line.length, 0) };
}

function overOwedCaps(totals: OwedTotals): boolean {
  return totals.lines > MAX_OWED_LINES || totals.chars > MAX_OWED_LINE_CHARS;
}

/**
 * Drops the oldest owed lines past the workspace caps, counting them in their wake's dropped.
 * Lines go whole, so each kept line keeps all the text its filter tested.
 */
function capOwedLines(wakes: WatcherWake[]): void {
  const totals = owedTotals(wakes);
  for (const wake of wakes) {
    let cut = 0;
    while (cut < wake.lines.length && overOwedCaps(totals)) {
      totals.lines--;
      totals.chars -= wake.lines[cut].length;
      cut++;
    }
    wake.lines = wake.lines.slice(cut);
    wake.dropped += cut;
  }
}

/** Counts an emptied wake's dropped lines, and its runs, in the newer `target`. */
function absorbEmptied(target: WatcherWake, emptied: WatcherWake): void {
  target.dropped += emptied.dropped;
  const firstRun = Math.min(target.firstRun ?? target.run, emptied.firstRun ?? emptied.run);
  if (firstRun < target.run) target.firstRun = firstRun;
  if (emptied.contextPrepared === true) target.contextPrepared = true;
}

/**
 * Merges each watcher's owed match wakes that capOwedLines emptied into its newest owed match
 * wake, adding their dropped counts, so the number of wakes stays as bounded as their lines. A
 * wake that a delivery in flight offers is never merged.
 */
function mergeEmptiedMatches(
  wakes: readonly WatcherWake[],
  offered: ReadonlySet<string>
): WatcherWake[] {
  const newest = new Map<string, WatcherWake>();
  const kept: WatcherWake[] = [];
  for (const wake of [...wakes].reverse()) {
    const owed = wake.kind === "match" && !offered.has(wake.id);
    const target = owed ? newest.get(wake.watcher) : undefined;
    if (target != null && wake.lines.length === 0) {
      absorbEmptied(target, wake);
      continue;
    }
    if (owed && target == null) newest.set(wake.watcher, wake);
    kept.push(wake);
  }
  return kept.reverse();
}

export function newWake(
  record: WatcherRecord,
  kind: WatcherWake["kind"],
  lines: string[],
  now: number,
  extra: {
    dropped?: number;
    firstRun?: number;
    cause?: string;
    exitCode?: number;
    scriptPath?: string;
  }
): WatcherWake {
  return {
    id: randomUUID(),
    watcher: record.name,
    kind,
    run: record.status.generation,
    lines,
    dropped: extra.dropped ?? 0,
    ...(extra.firstRun != null ? { firstRun: extra.firstRun } : {}),
    ...(extra.cause != null ? { cause: extra.cause } : {}),
    ...(extra.exitCode != null ? { exitCode: extra.exitCode } : {}),
    ...(extra.scriptPath != null ? { scriptPath: extra.scriptPath } : {}),
    filter: record.spec.monitor.filter,
    filterExclude: record.spec.monitor.filterExclude,
    wake: record.spec.wake,
    createdAt: iso(now),
  };
}

/**
 * Owes a wake in `file`. A match merges into the watcher's owed match wake of the same run that
 * `offered` (the ids a delivery in flight offers) does not hold; the owed lines stay under their
 * caps.
 */
export function addOwedWake(
  file: WatchersFile,
  record: WatcherRecord,
  kind: WatcherWake["kind"],
  lines: readonly string[],
  owing: { extraDropped: number; offered: ReadonlySet<string>; now: number }
): void {
  const index = kind === "match" ? owedMatchIndex(file.wakes, record, owing.offered) : -1;
  const merged = file.wakes[index] ?? { lines: [], dropped: 0 };
  const bounded = wakeLines([...merged.lines, ...lines]);
  const wake = newWake(record, kind, bounded.lines, owing.now, {
    dropped: merged.dropped + bounded.dropped + owing.extraDropped,
    firstRun: file.wakes[index]?.firstRun,
  });
  // The compaction already started for the wake it extends; its new lines need no second one.
  if (file.wakes[index]?.contextPrepared === true) wake.contextPrepared = true;
  // The merged wake moves to the end: capOwedLines drops lines in array order, and its new lines
  // are the newest owed output.
  if (index !== -1) file.wakes.splice(index, 1);
  file.wakes.push(wake);
  capOwedLines(file.wakes);
  file.wakes = mergeEmptiedMatches(file.wakes, owing.offered);
}

/**
 * The matched lines of a finished scheduled run, from the tail of its output.log. The run's own
 * handle reads it: a sandboxed run can put a symlink where its output.log was, and the handle
 * opens the record only as a regular file, never through a symlink (openRecordFile).
 */
export async function readMatchedLines(
  output: Pick<BackgroundHandle, "getOutputFileSize" | "readOutput">,
  spec: WatcherSpec
): Promise<string[]> {
  const size = await output.getOutputFileSize();
  // One byte before the tail too: it tells whether the tail starts a line.
  const start = Math.max(0, size - MAX_OUTPUT_TAIL_BYTES - 1);
  let text = (await output.readOutput(start, size - start, { final: true })).content;
  if (start > 0) {
    const lineStart = text.indexOf("\n") + 1;
    text = lineStart === 0 ? "" : text.slice(lineStart);
  }
  const compiled = compileWatcherFilter(spec.monitor.filter);
  if ("error" in compiled) return [];
  const pattern = compiled.matcher;
  // Matched as the streaming monitor matches (BackgroundProcessManager.processMonitorContent).
  return text
    .split("\n")
    .map(stripAnsiControlChars)
    .filter(
      (line) =>
        line.length > 0 &&
        pattern.test(lineHead(line, WATCHER_FILTER_LINE_MAX_CHARS)) !== spec.monitor.filterExclude
    );
}

/** Digest of a run's matched lines; undefined for a run without one, so the next match wakes. */
export function matchedDigest(lines: readonly string[]): string | undefined {
  return lines.length === 0
    ? undefined
    : createHash("sha256").update(lines.join("\n")).digest("hex");
}

function recentWakeTimes(status: WatcherStatus, now: number): number[] {
  return status.wakeTimes.filter((at) => at > now - DAY_MS);
}

/**
 * When a watcher at its wake cap may be armed again: the time enough of its counted wakes are
 * 24 h old to bring it under `cap`. Undefined when it is under the cap now.
 */
export function wakeCapRearmAt(
  status: WatcherStatus,
  cap: number,
  now: number
): number | undefined {
  const recent = recentWakeTimes(status, now).sort((a, b) => a - b);
  if (recent.length < cap) return undefined;
  return recent[recent.length - cap] + DAY_MS;
}

/** The cap of each watcher that this delivery brings to its wake cap. */
export function wakeCapsReached(
  file: WatchersFile,
  wakes: readonly WatcherWake[],
  now: number
): Map<string, number> {
  const names = new Set(wakes.map((wake) => wake.watcher));
  const reached = new Map<string, number>();
  for (const record of file.watchers) {
    const cap = record.spec.wakeCapPerDay;
    if (cap == null) continue;
    if (names.has(record.name) && recentWakeTimes(record.status, now).length + 1 >= cap) {
      reached.set(record.name, cap);
    }
  }
  return reached;
}

/** Counts one delivered wake turn for each watcher in it; one at its cap pauses. */
export function countDeliveredWake(
  file: WatchersFile,
  wakes: readonly WatcherWake[],
  now: number
): void {
  const names = new Set(wakes.map((wake) => wake.watcher));
  for (const record of file.watchers) {
    if (!names.has(record.name)) continue;
    const wakeTimes = [...recentWakeTimes(record.status, now), now];
    const cap = record.spec.wakeCapPerDay;
    const capped = cap != null && wakeTimes.length >= cap;
    record.status = {
      ...record.status,
      wakeTimes,
      wakes: record.status.wakes + 1,
      ...(capped ? { state: "paused" as const, pausedBy: "wake-cap" as const } : {}),
    };
  }
}

/** Drops the match wakes of watchers the wake cap paused; true when it dropped any. */
export function dropCapPausedMatches(file: WatchersFile): boolean {
  const paused = new Set(
    file.watchers.filter((record) => record.status.pausedBy === "wake-cap").map((r) => r.name)
  );
  const kept = file.wakes.filter((wake) => !(wake.kind === "match" && paused.has(wake.watcher)));
  const dropped = kept.length !== file.wakes.length;
  file.wakes = kept;
  return dropped;
}

/** The watcher's match count across its runs, after its current run reports runMatches. */
export function countRunMatches(
  status: WatcherStatus,
  runMatches: number
): Partial<WatcherStatus> & { matches: number } {
  const run = status.run;
  return {
    matches: status.matches + Math.max(0, runMatches - (run?.matches ?? 0)),
    ...(run != null ? { run: { ...run, matches: runMatches } } : {}),
  };
}
