import * as path from "node:path";
import type { ExecProcessGroup, ExecStream } from "@/node/runtime/Runtime";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import type { HostClock } from "@/node/utils/hostClock";

/**
 * How long a bash-only call's work gets, after its shell exits, before what the shell left
 * running moves to the background, and after the work exits, before its output pipes are closed.
 * A helper the script starts with `&` that ends at once, or a `setsid` process that leaves the
 * group, needs a few ms.
 */
export const SHELL_EXIT_GRACE_MS = 250;
/** How many of the processes a call left running its result lists, and the length of each. */
const SURVIVORS_LISTED = 5;
const SURVIVOR_COMMAND_CHARS = 100;

/**
 * The work of a foreground bash call: its shell, and for a bash-only call what the shell left
 * running in its process group (ExecStream.processGroup). The work exits with the shell's code
 * once that group drained.
 */
export class BashCallWork {
  /** The shell's exit code, once the work exited. */
  readonly exit: Promise<number>;
  private readonly group: ExecProcessGroup | undefined;
  private shellExited = false;

  constructor(
    private readonly stream: ExecStream,
    private readonly clock: HostClock | undefined
  ) {
    const group = stream.processGroup;
    this.group = group;
    void stream.exitCode.then(
      () => (this.shellExited = true),
      () => undefined
    );
    this.exit =
      group === undefined
        ? stream.exitCode
        : stream.exitCode.then(async (code) => {
            await group.drained;
            return code;
          });
    void this.exit.catch(() => undefined);
  }

  /** Whether the work exited, by the last check of its group. */
  exited(): boolean {
    return this.shellExited && (this.group?.isDrained() ?? true);
  }

  /**
   * Calls `closeOutput` when the output `reads` still run SHELL_EXIT_GRACE_MS after the work
   * exited: a process that left the group (a `setsid` one) can hold a pipe open.
   */
  closeOutputAfterExit(reads: Promise<unknown>, closeOutput: () => void): void {
    if (this.group === undefined) return;
    void this.exit
      .then(() =>
        raceWithAbortAndTimeout(reads, { timeoutMs: SHELL_EXIT_GRACE_MS, clock: this.clock })
      )
      .then((settled) => {
        if (settled.kind === "timeout") closeOutput();
      })
      .catch(() => undefined);
  }

  /**
   * The race entry that moves the call to the background when what its shell started still runs
   * in its group SHELL_EXIT_GRACE_MS after the shell's exit. It never settles otherwise.
   */
  outlivesShell(): Array<Promise<"backgrounded">> {
    const group = this.group;
    if (group === undefined) return [];
    return [
      this.stream.exitCode.then(async () => {
        const settled = await raceWithAbortAndTimeout(group.drained, {
          timeoutMs: SHELL_EXIT_GRACE_MS,
          clock: this.clock,
        });
        return settled.kind === "timeout"
          ? ("backgrounded" as const)
          : new Promise<"backgrounded">(() => undefined);
      }),
    ];
  }

  /**
   * The first line of the result of the call moved to the background, as `processId`. A shell
   * that already exited left processes running in its group: the line lists them.
   */
  async backgroundHead(processId: string): Promise<string> {
    if (!this.shellExited || this.group === undefined) {
      return `Process sent to background with ID: ${processId}`;
    }
    const exitCode = await this.stream.exitCode;
    const { listed, total } = await this.group.members(SURVIVORS_LISTED);
    const lines = listed.map(({ pid, command }) => {
      // One line each: a subshell's command line is its parent's, the call's whole script.
      // An absolute path names its file only: a `xum tool` child's node binary and CLI bundle
      // paths would otherwise fill the line before its arguments.
      const line = command
        .split(/\s+/)
        .map((word) => (word.startsWith("/") ? path.posix.basename(word) : word))
        .join(" ");
      return line.length > SURVIVOR_COMMAND_CHARS
        ? `  ${pid} ${line.slice(0, SURVIVOR_COMMAND_CHARS)}…`
        : `  ${pid} ${line}`;
    });
    if (total > listed.length) lines.push(`  and ${total - listed.length} more`);
    return [
      `Script exited with code ${exitCode}. What it started keeps running, as background process ID: ${processId}`,
      ...lines,
    ].join("\n");
  }
}
