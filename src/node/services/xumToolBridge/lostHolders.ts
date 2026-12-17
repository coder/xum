/**
 * Holders lost to a Xum restart (bash-only experiment). A blocking `xum tool` call holds the
 * output of the children it runs or waits on (bridgedHolders.ts), and its CLI dies with the Xum
 * process: the shell's redirection of that output is gone. Such a call never gets an end row in
 * its side log (a crash writes none, and a stop leaves it out: XumToolBridgeService.beginShutdown),
 * so the next start finds it open. Its children are stopped, and the workspace is told once how to
 * re-attach each, so that its output goes where it went before.
 */
import * as path from "node:path";
import type { BridgeCallRecord } from "@/common/types/stream";
import { judgeHolder, type HolderEvidence } from "@/node/utils/concurrency/processLiveness";
import type { BridgeCallForRecovery } from "./bridgeCallLog";

/** An open call of a previous process that held children. */
export interface LostHolder {
  readonly record: BridgeCallRecord;
  readonly taskIds: readonly string[];
  /**
   * When the call recorded its children, or a waiting send delivered its message: a report before
   * that answered an earlier call.
   */
  readonly workTs: number;
}

/**
 * The calls in one workspace's side log that a previous process of a build like this one left
 * open while they held children. Age proves nothing: a call's wait does not run out while Xum is
 * down. An older build's open call is not one: its crash left the call open for good, and its
 * children ran on and reported to the parent as wakes.
 */
export function lostHoldersOf(
  calls: readonly BridgeCallForRecovery[],
  startedAt: number
): LostHolder[] {
  return calls.flatMap(({ record, facts }) => {
    const work = record.work;
    if (work?.kind !== "tasks" || !cutByRestart(record, facts, startedAt)) return [];
    const workTs = facts.deliveredTs ?? facts.workTs ?? record.ts;
    return [{ record, taskIds: work.taskIds, workTs }];
  });
}

/** Whether a call is one a previous process of this build left open when it ended. */
function cutByRestart(
  record: BridgeCallRecord,
  facts: BridgeCallForRecovery["facts"],
  startedAt: number
): boolean {
  return (
    record.result == null &&
    record.ts < startedAt &&
    facts.holdsAcrossRestart &&
    !heldByLiveProcess(facts.holderProcess)
  );
}

/**
 * Whether the Xum process that ran the call still runs: another backend on this root, whose call
 * is live whatever its age. Unknown evidence counts as live, so the call stays open.
 */
function heldByLiveProcess(holder: HolderEvidence | null): boolean {
  return holder != null && !judgeHolder(holder, false).dead;
}

/** The end row of a lost call: it failed, and its children were stopped. */
export const LOST_HOLDER_OUTPUT = {
  error: "Interrupted: Xum stopped, so the tasks this call held were stopped",
} as const;

const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
/** A stdout redirection (`>`, `>>`, `&>`), not one of another descriptor (`2>`, `>&1`). */
const STDOUT_REDIRECT = /(?:^|[^0-9>&])(?:&>>?|>>?)[ \t]*([^\s;&|<>()]+)/g;
/** A copy of stdout onto another descriptor (`>&2`, `1>&2`): stdout then goes where that one goes. */
const STDOUT_DUP = /(?:^|[^0-9>&])1?>&/;
/** A directory change: a relative file after it is not where a new bash call would write. */
const DIRECTORY_CHANGE = /(?:^|[\s;&|(])(?:cd|pushd)(?:\s|$)/;
const ABSOLUTE_PATH = /^["']?[/~]/;
/**
 * A file name a new shell reads as the same literal text: plain characters, or one quoted span
 * with no expansion or escape in it. Anything else (a variable the script set, a glob, a
 * backslash escape) can name another file there, or be cut short by this parse.
 */
const LITERAL_TARGET = /^(?:[\w./~+@%:,=-]+|'[^']*'|"[^"$`\\]*")$/;
/** Where a shell command ends: a pipe (its stdout goes on), `;`, `&&`, `||`, or a lone `&`. */
const COMMAND_END = /[|;]|&&|(?<![>&])&(?![>&])/;

/** The text with each quoted span's inside masked, so a `>` in an argument is not a redirection. */
function maskQuotes(text: string): string {
  return text.replace(
    QUOTED,
    (quoted) => `${quoted[0]}${"x".repeat(quoted.length - 2)}${quoted[0]}`
  );
}

/**
 * The file the command at `at` sends its stdout to, as the script writes it, or null. Only that
 * command's own redirections count: a later command's file is not the child's. Null when it has
 * more than one, or copies stdout elsewhere: the shell's last redirection wins, and which file
 * then got the output is the shell's to tell.
 */
function stdoutTargetAt(script: string, masked: string, at: number, end: number): string | null {
  const command = masked.slice(at, end);
  const own = command.slice(0, COMMAND_END.exec(command)?.index ?? command.length);
  const matches = [...own.matchAll(STDOUT_REDIRECT)];
  const match = matches[0];
  if (match?.[1] == null || matches.length > 1 || STDOUT_DUP.test(own)) return null;
  const targetStart = at + match.index + match[0].length - match[1].length;
  return script.slice(targetStart, targetStart + match[1].length);
}

/**
 * Whether a new bash call names the same file with this text. Each bash call starts in the
 * workspace with a fresh shell: a variable the script set is unset there, and after a `cd` a
 * relative file names another file.
 */
function sameFileInNewShell(target: string, scriptBefore: string): boolean {
  if (!LITERAL_TARGET.test(target)) return false;
  return ABSOLUTE_PATH.test(target) || !DIRECTORY_CHANGE.test(scriptBefore);
}

/**
 * The `xum tool <toolName>` command line of a bash script and the literal file its stdout went
 * to. Target null when the command redirects no stdout; when the script runs the tool more than
 * once (the call's own line is unknown) or when its file is not literal text a new shell reads the
 * same (expansion, an escape, a `cd` before it), the line is the whole script, so the reader can
 * work the file out.
 */
export function holderCommandOf(
  script: string,
  toolName: string
): { line: string; target: string | null } | null {
  const masked = maskQuotes(script);
  const commands = [...masked.matchAll(new RegExp(`xum tool ${toolName}(?![\\w-])`, "g"))];
  if (commands.length > 1) return { line: script.trim(), target: null };
  const at = commands[0]?.index;
  if (at == null) return null;
  const lineStart = masked.lastIndexOf("\n", at) + 1;
  const lineEnd = masked.indexOf("\n", at);
  const end = lineEnd < 0 ? masked.length : lineEnd;
  const target = stdoutTargetAt(script, masked, at, end);
  if (target != null && !sameFileInNewShell(target, masked.slice(0, at))) {
    return { line: script.trim(), target: null };
  }
  return { line: script.slice(lineStart, end).trim(), target };
}

/** A child that lost its holder, as the notice names it. */
export interface LostHolderChild {
  readonly taskId: string;
  readonly title: string;
  /** The command that held it, when the workspace's history still has it. */
  readonly command: { line: string; target: string | null } | null;
}

const LINE_PREVIEW_CHARS = 200;
const TITLE_PREVIEW_CHARS = 80;

const RESUME_MESSAGE =
  "Xum restarted and stopped you. Continue your task and finish with your report.";

/**
 * The text as one Markdown code span: its fence is longer than any run of backticks in it, so
 * no character of the text can end the span (CommonMark), and line breaks become spaces.
 */
function codeSpan(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, " ");
  const longestRun = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  if (longestRun === 0) return `\`${flat}\``;
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${flat} ${fence}`;
}

function reattachLine(child: LostHolderChild): string {
  const send = `xum tool task_send_message --task_id ${child.taskId} --wait --message '${RESUME_MESSAGE}'`;
  // Security: the title is a model's tool input, so it is shown as quoted data, never as prose.
  const name = `- ${child.taskId} (title ${codeSpan(child.title.slice(0, TITLE_PREVIEW_CHARS))})`;
  const target = child.command?.target;
  if (target != null) return `${name}: ${codeSpan(`${send} >> ${target} 2>&1`)}`;
  const ran =
    child.command != null
      ? `; it ran ${codeSpan(child.command.line.slice(0, LINE_PREVIEW_CHARS))}`
      : "";
  return `${name}: ${codeSpan(send)}${ran}`;
}

/** What the workspace reads once after the restart: which children lost their holder, and how to re-attach each. */
export function lostHoldersNotice(children: readonly LostHolderChild[]): string {
  return [
    "Xum restarted, and the `xum tool` calls that held these sub-agents' output ended with it, so Xum stopped them: nothing prints what they say until you re-attach them. Re-attach each before you message it, with a bash call with async_after_ms 0, so its answer goes where its output went before:",
    ...children.map(reattachLine),
  ].join("\n");
}

/**
 * The claim a backend holds while it recovers the calls a restart cut
 * (TaskService.claimLostHolderRecovery), so backends sharing the root tell each workspace once.
 */
export function lostHolderRecoveryLockPath(rootDir: string): string {
  return path.join(rootDir, "locks", "lost-holder-recovery.lock");
}
