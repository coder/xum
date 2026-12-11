import { RE2JS } from "re2js";

import type { BackgroundProcessMonitorConfig } from "@/node/services/backgroundProcessManager";
import type { DurableWatcherSpec } from "@/node/services/bashMonitorRegistryStore";

/** A durable watcher's filter sees at most this many characters of each output line. */
export const WATCHER_FILTER_LINE_MAX_CHARS = 4096;

// Ordinary filters compile to under 100 instructions; counted repetitions expand, so
// `(?:a?){1000}a{1000}` takes 3002 and 110 ms on a 4096-character line.
const WATCHER_FILTER_MAX_INSTRUCTIONS = 1000;

export interface WatcherLineMatcher {
  test(line: string): boolean;
}

/**
 * Compiles a durable watcher's filter with RE2, which matches in linear time: Xum relaunches the
 * filter after every restart and tests it in the backend process, where a backtracking RegExp
 * could freeze the backend on one output line at every launch.
 */
export function compileWatcherFilter(
  filter: string
): { matcher: WatcherLineMatcher } | { error: string } {
  let compiled: RE2JS;
  try {
    compiled = RE2JS.compile(filter);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const instructions = Number(compiled.re2().numberOfInstructions());
  if (instructions > WATCHER_FILTER_MAX_INSTRUCTIONS) {
    return {
      error: `it compiles to ${instructions} RE2 instructions, more than the ${WATCHER_FILTER_MAX_INSTRUCTIONS} allowed`,
    };
  }
  return {
    matcher: { test: (line) => compiled.test(line.slice(0, WATCHER_FILTER_LINE_MAX_CHARS)) },
  };
}

/** The monitor of a durable watcher's run. Xum restarts the run when it exits: only matches wake. */
export function watcherRunMonitor(
  filter: string,
  exclude: boolean,
  durable: DurableWatcherSpec
): BackgroundProcessMonitorConfig | { error: string } {
  const compiled = compileWatcherFilter(filter);
  if ("error" in compiled) return compiled;
  return {
    filter,
    pattern: compiled.matcher,
    exclude,
    cooldownMs: durable.cooldownMs,
    ...(durable.maxEvents != null ? { maxEvents: durable.maxEvents } : {}),
    wakeOnExit: false,
    durable,
  };
}
