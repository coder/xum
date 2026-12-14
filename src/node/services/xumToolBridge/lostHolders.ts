/**
 * Holders lost to a Xum restart (bash-only experiment). A blocking `xum tool` call holds the
 * output of the children it runs or waits on (bridgedHolders.ts), and its CLI dies with the Xum
 * process: the shell's redirection of that output is gone. Such a call never gets an end row in
 * its side log (a crash writes none, and a stop leaves it out: XumToolBridgeService.beginShutdown),
 * so the next start finds it open. Its children are stopped, and the workspace is told once how to
 * re-attach each, so that its output goes where it went before.
 */
import type { BridgeCallRecord } from "@/common/types/stream";
import { BRIDGED_CALL_MAX_WAIT_MS } from "./bridgedCall";

/** An open call of a previous process that held children. */
export interface LostHolder {
  readonly record: BridgeCallRecord;
  readonly taskIds: readonly string[];
}

/** Whether a call that started at `ts` could still wait when a process that started at `startedAt` began. */
function couldHoldAt(ts: number, startedAt: number): boolean {
  return ts < startedAt && startedAt - ts <= BRIDGED_CALL_MAX_WAIT_MS;
}

/**
 * The calls in one workspace's side log that a previous process left open while they held
 * children. A call older than the longest bridged wait had timed out before that process ended.
 */
export function lostHoldersOf(
  records: readonly BridgeCallRecord[],
  startedAt: number
): LostHolder[] {
  return records.flatMap((record) =>
    record.result == null && record.work?.kind === "tasks" && couldHoldAt(record.ts, startedAt)
      ? [{ record, taskIds: record.work.taskIds }]
      : []
  );
}

/** The end row of a lost call: it failed, and its children were stopped. */
export const LOST_HOLDER_OUTPUT = {
  error: "Interrupted: Xum stopped, so the tasks this call held were stopped",
} as const;

const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
/** A stdout redirection (`>`, `>>`, `&>`), not one of another descriptor (`2>`, `>&1`). */
const STDOUT_REDIRECT = /(?:^|[^0-9>&])(?:&>>?|>>?)[ \t]*([^\s;&|<>()]+)/;

/** The text with each quoted span's inside masked, so a `>` in an argument is not a redirection. */
function maskQuotes(text: string): string {
  return text.replace(
    QUOTED,
    (quoted) => `${quoted[0]}${"x".repeat(quoted.length - 2)}${quoted[0]}`
  );
}

/**
 * The `xum tool <toolName>` command line of a bash script and the file its stdout went to, as
 * written (the next shell expands it again); target null when the line redirects no stdout.
 */
export function holderCommandOf(
  script: string,
  toolName: string
): { line: string; target: string | null } | null {
  const masked = maskQuotes(script);
  const at = masked.search(new RegExp(`xum tool ${toolName}(?![\\w-])`));
  if (at < 0) return null;
  const lineStart = masked.lastIndexOf("\n", at) + 1;
  const lineEnd = masked.indexOf("\n", at);
  const end = lineEnd < 0 ? masked.length : lineEnd;
  const match = STDOUT_REDIRECT.exec(masked.slice(at, end));
  const line = script.slice(lineStart, end).trim();
  if (match == null) return { line, target: null };
  const targetStart = at + match.index + match[0].length - match[1].length;
  return { line, target: script.slice(targetStart, targetStart + match[1].length) };
}

/** A child that lost its holder, as the notice names it. */
export interface LostHolderChild {
  readonly taskId: string;
  readonly title: string;
  /** The command that held it, when the workspace's history still has it. */
  readonly command: { line: string; target: string | null } | null;
}

const LINE_PREVIEW_CHARS = 200;

const RESUME_MESSAGE =
  "Xum restarted and stopped you. Continue your task and finish with your report.";

function reattachLine(child: LostHolderChild): string {
  const send = `xum tool task_send_message --task_id ${child.taskId} --wait --message '${RESUME_MESSAGE}'`;
  const target = child.command?.target;
  if (target != null) return `- ${child.taskId} (${child.title}): \`${send} >> ${target} 2>&1\``;
  const ran =
    child.command != null ? `; it ran \`${child.command.line.slice(0, LINE_PREVIEW_CHARS)}\`` : "";
  return `- ${child.taskId} (${child.title}): \`${send}\`${ran}`;
}

/** What the workspace reads once after the restart: which children lost their holder, and how to re-attach each. */
export function lostHoldersNotice(children: readonly LostHolderChild[]): string {
  return [
    "Xum restarted, and the `xum tool` calls that held these sub-agents' output ended with it, so Xum stopped them: nothing prints what they say until you re-attach them. Re-attach each before you message it, with a bash call with async_after_ms 0, so its answer goes where its output went before:",
    ...children.map(reattachLine),
  ].join("\n");
}
