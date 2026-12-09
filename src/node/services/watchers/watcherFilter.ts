import { RE2JS } from "re2js";

/**
 * A durable watcher's filter is tested against at most this many characters of each output
 * line. RE2 matches in time linear in the line, so this cap and WATCHER_FILTER_MAX_INSTRUCTIONS
 * bound the work of one test.
 */
export const WATCHER_FILTER_LINE_MAX_CHARS = 4096;

/**
 * The most RE2 instructions a filter may compile to. Ordinary filters take under 100; counted
 * repetitions expand, so `(?:a?){1000}a{1000}` takes 3002 and 110 ms on a 4096-character line.
 */
export const WATCHER_FILTER_MAX_INSTRUCTIONS = 1000;

/** Tests one output line; the BackgroundProcessManager monitor takes it in place of a RegExp. */
export interface WatcherLineMatcher {
  test(line: string): boolean;
}

/**
 * Compiles a durable watcher's filter with RE2, which matches in linear time: the filter is agent
 * text that Xum relaunches after every restart and tests in the backend process, so a JavaScript
 * RegExp that backtracks catastrophically on one output line would freeze the backend at every
 * launch. RE2 syntax has no backreferences or lookarounds, and such a filter does not compile.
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
      error: `it compiles to ${instructions} RE2 instructions, more than the ${WATCHER_FILTER_MAX_INSTRUCTIONS} allowed: use smaller repetition counts`,
    };
  }
  return { matcher: { test: (line) => compiled.test(line) } };
}
