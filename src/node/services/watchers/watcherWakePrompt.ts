import type { MuxMessageMetadata, WatcherWakeOutput } from "@/common/types/message";

import { toWatcherTaskId } from "@/node/services/tools/taskId";

import type { WatcherEndCause } from "./watcherReconciler";
import type { WatcherWake } from "./watcherStore";

const WATCHER_RESET_BOUNDARY_MESSAGE =
  "Watcher wake context reset. Earlier chat history is preserved on disk, but this wake and the requests after it start from this boundary.";

/** The call a watcher wake's matched lines reach the model through (see replayWatcherOutputAsToolResults). */
export const WATCHER_OUTPUT_TOOL_NAME = "read_watcher_output";

/** Why a watcher ended, in the words its wake shows. */
const END_CAUSE_TEXT: Record<WatcherEndCause, string> = {
  stopped: "it was stopped",
  failed: "its script failed 5 runs in a row",
  exited: "its process exited with code 0",
  expired: "it expired",
  max_events: "it reached its max_events limit",
  script_missing: "its saved script file was deleted",
  invalid_filter: "its saved filter is not a valid regex",
};

function endCauseText(wake: WatcherWake): string {
  const cause = wake.cause;
  if (cause == null) return "it ended";
  if (cause === "script_missing" && wake.scriptPath != null) {
    return `its saved script file ${wake.scriptPath} was deleted`;
  }
  return Object.hasOwn(END_CAUSE_TEXT, cause) ? END_CAUSE_TEXT[cause as WatcherEndCause] : cause;
}

function describeWake(wake: WatcherWake): string {
  const head = `Watcher "${wake.watcher}" (task id ${toWatcherTaskId(wake.watcher)})`;
  if (wake.kind === "ended") {
    const cause = endCauseText(wake);
    // "exited" is a clean exit: its cause text already says code 0.
    const code =
      wake.exitCode != null && wake.cause !== "exited" ? ` (last exit code ${wake.exitCode})` : "";
    return `${head} ended: ${cause}${code}. Arm it again if you still need it.`;
  }
  return `${head} matched output in run ${wake.run}. Its lines are in the ${WATCHER_OUTPUT_TOOL_NAME} result.`;
}

/** The note each watcher left itself, once per watcher, in wake order. */
function describeNotes(wakes: readonly WatcherWake[]): string[] {
  const notes = new Map<string, string>();
  for (const wake of wakes) {
    if (wake.wake.note != null && wake.wake.note.length > 0)
      notes.set(wake.watcher, wake.wake.note);
  }
  return [...notes].map(([watcher, note]) => `Note for "${watcher}": ${note}`);
}

/** `capsReached`: the watchers this wake pauses, with their wake cap. */
export function buildWatcherWakePrompt(
  wakes: readonly WatcherWake[],
  capsReached: ReadonlyMap<string, number> = new Map()
): string {
  const paused = [...capsReached].map(
    ([watcher, cap]) =>
      `Watcher "${watcher}" is paused after ${cap} wakes in 24 h. Fix its filter, then arm it again; the cap still counts these wakes.`
  );
  return [
    "A durable watcher needs you. Continue from this event.",
    ...wakes.map(describeWake),
    ...describeNotes(wakes),
    ...paused,
  ].join("\n\n");
}

/** The wake card of a monitor wake renders watcher wakes too; the task id names the watcher. */
export function buildWatcherWakeMetadata(
  wakes: readonly WatcherWake[]
): Extract<MuxMessageMetadata, { type: "bash-monitor-wake" }> {
  return {
    type: "bash-monitor-wake",
    records: wakes.map((wake) => ({
      processId: toWatcherTaskId(wake.watcher),
      wakeUpdatedAt: wake.createdAt,
      kind: "match" as const,
      displayName: wake.watcher,
      filter: wake.filter,
      filterExclude: wake.filterExclude,
      ...(wake.kind === "ended"
        ? {
            terminal: {
              status: "exited" as const,
              ...(wake.exitCode != null ? { exitCode: wake.exitCode } : {}),
            },
          }
        : {}),
    })),
    watcherOutput: wakes
      .filter((wake) => wake.kind === "match")
      .map(
        (wake): WatcherWakeOutput => ({
          watcher: wake.watcher,
          run: wake.run,
          lines: wake.lines,
          dropped: wake.dropped,
        })
      ),
  };
}

export interface WatcherWakeContext {
  /** Used when the prompt cache is cold; a warm one always keeps the full context. */
  mode: WatcherWake["wake"]["context"];
  /** What a reset wake starts from; it points at a note only when the wake has one. */
  resetBoundaryText: string;
}

/** The context of one wake turn: the most any of its watchers asked for (normal, compact, reset). */
export function watcherWakeContext(wakes: readonly WatcherWake[]): WatcherWakeContext {
  const asked = new Set(wakes.map((wake) => wake.wake.context));
  const mode = asked.has("normal") ? "normal" : asked.has("compact") ? "compact" : "reset";
  const resetBoundaryText =
    describeNotes(wakes).length > 0
      ? `${WATCHER_RESET_BOUNDARY_MESSAGE} Use the watcher's note to find what you need.`
      : WATCHER_RESET_BOUNDARY_MESSAGE;
  return { mode, resetBoundaryText };
}
