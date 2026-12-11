/**
 * This oracle owns the bash tool's output contract as the model sees it: a foreground result
 * holds the whole output, or an empty output with an overflow note and file that tell the truth,
 * and its status is the command's; a background command's pages rebuild its output. It owns the
 * stream reader, the limit handler, the safe text and the result builders of `bash.ts`,
 * the page cutter of `backgroundProcessManager.ts`, and `bashTaskReport.ts`.
 *
 * ```ts
 * bash({ script: "printf 'a\\r\\nb\\r\\n'" }) // → output "a\nb"
 * bash({ script: "seq 300" }) // → all 300 lines, no note
 * bash({ script: "seq 400; exit 7" })
 *   // → success false, exitCode 7, output "", note "Full output (400 lines) saved to <file>"
 * bash({ script: "<5 lines>; <a 1025-byte line>; <5 lines>" })
 *   // → note "Output stopped at line 6 (…per-line limit…)", the file holds the first 5 lines
 * join(the pages of a background read, as each page's note says) // → the output, its last "\n" dropped
 * ```
 *
 * `printf 'a\r\nb\r\n'` prints two lines, so why would a model see four? A lone CR ends a line
 * (a progress bar redraws with it) and so does LF, but a CRLF is one line end, and the splitter
 * reads the bytes in chunks: a CR at a chunk's end may be the first half of a CRLF.
 *
 * Three parts make the behavior. The splitter cuts each stream's bytes into lines at LF, CRLF or
 * a lone CR, and shows each line as safe text: ANSI SGR sequences go, and every other C0 control
 * but tab, DEL, every C1 control, U+FFFD and every byte outside UTF-8 shows as `\xHH` escapes of
 * its bytes. The limit handler counts raw bytes as written: past 300 lines or 16384 bytes (the
 * display limits) the output goes to a file instead; past 1024 bytes on one line or 102400 bytes
 * in all (the hard limits) it stops reading. The page cutter cuts a background read at 16384 bytes
 * and says how the next part joins.
 *
 * For every output within the limits, `output` is its safe text with LF line ends and one final
 * line end dropped, the result has no overflow note, and the provider sanitizer passes `output`
 * unchanged ("within the limits, the model sees all of it"). For every output over a limit,
 * `output` is "", the note names the first limit passed with its numbers, and the file at the
 * note's path holds the output's first N lines, LF-joined, N being the count the note gives: every
 * line, unless the note says where reading stopped, at which line and which hard limit ("over a
 * limit, no partial output, and the note tells the truth"). For every command, `exitCode` is the
 * status it exited with and `success` is true only for 0, overflow or not, and a hard stop says
 * the command may have been cut short ("the status is the command's"). For every background output
 * and read timing, each page is at most 16384 bytes, each capped page names the next call and says
 * whether the next part starts a new line or continues this one, joining the pages that way gives
 * the decoded output with its last "\n" dropped, and the task report of a page reads back as its
 * fields, its fence closing only at its own end ("background pages rebuild the output"). For every
 * script, `execute` resolves to a value that `BashToolResultSchema` accepts ("no throw, a valid
 * result").
 *
 * The model is the generated output itself: writes of runs of lines built from a table of byte
 * pieces (words, multi-byte characters, tabs, SGR and other escapes, NUL, controls, invalid bytes)
 * with their line ends, each on stdout or stderr (a run may join the write before it, so a chunk
 * can hold different lines), and the status the command exits with. From it alone
 * the model computes each line's safe text (with its own UTF-8 table, Unicode 15 Table 3-7), the
 * raw byte counts, the first limit passed and where a hard limit stops reading. Foreground
 * histories run the real `createBashTool` on a scripted runtime that hands the writes over in
 * chunks of a chosen size, switches streams only after the tool read the previous write, and dies
 * with status 141 (SIGPIPE) when the tool closes its streams before it wrote everything, as a
 * shell builtin does. The command keeps its own record of that broken pipe and of the bytes it
 * got written, which says whether the tool stopped reading where its note says; an endless
 * command (as `yes`) writes its last line on to a fixed ceiling, and marks itself not stopped if
 * it gets there. Background histories run real processes under a real
 * `BackgroundProcessManager`, read after exit or while the process waits on a gate file.
 *
 * Limits: the time order of lines across stdout and stderr is not promised, so a line left open
 * (no line end, or a CR that may start a CRLF) when the other stream writes is not generated. A
 * command that ignores SIGPIPE is not modeled. Background pages are decoded text, not safe text,
 * and so is the output of the truncate policy (IPC), whose callers parse it; filtered reads,
 * monitors and the truncate policy are not checked. The report trims
 * trailing whitespace from the output it fences.
 */

import { oracleProperty } from "@tanstack/oracles";
import {
  AFTER_EXIT,
  BACKGROUND_STATES,
  backgroundArb,
  backgroundBuilt,
  backgroundModel,
  backgroundReached,
  BASH_OUTPUT,
  bgSegment,
  CUT_STATES,
  CUTS,
  checkCuts,
  checkOver,
  checkPages,
  checkStatus,
  checkValidResult,
  checkWithin,
  DECISION,
  declaring,
  DESCRIPTION,
  driveBackground,
  driveForeground,
  END,
  foregroundArb,
  foregroundModel,
  foregroundReached,
  measuredBesides,
  NEXT_CALL,
  NO_THROW,
  OVER,
  OVER_HISTORIES,
  type Page,
  PAGES,
  PIECE,
  resolveBackground,
  resolveForeground,
  STATUS,
  STATUS_HISTORIES,
  TASK_AWAIT,
  WHILE_RUNNING,
  WITHIN,
  WITHIN_HISTORIES,
  checkStopped,
  driveStopped,
  resolveStopped,
  STOPPED,
  STOPPED_STATES,
  stoppedArb,
  stoppedBuilt,
  stoppedModel,
  stoppedReached,
  withReports,
  withResult,
  type WriterRecord,
} from "./bashOutputLimitsModel";

const leadDecision = (date: string) =>
  `Decision by the oracle program lead under delegation from Thomas Kosiewski (GitHub ThomasK33), ${date}`;
const ORACLE_LEAD = leadDecision("2026-12-06");

const withinStates = [
  "within the limits",
  "exactly 300 lines",
  "exactly 16384 bytes",
  "a CRLF line end",
  "a CRLF across chunks",
  "a lone CR",
  "unsafe text",
  "both streams",
  "stderr only",
];
oracleProperty({
  id: "bash-output-within-the-limits",
  owns: [
    "src/node/services/tools/bash.ts#consumeOutputStream",
    "src/node/services/tools/bash.ts#createLineHandler",
    "src/node/services/tools/bashOutput.ts#safeOutputText",
    "src/node/services/tools/bash.ts#formatResult",
  ],
  law: {
    statement:
      "For every foreground output within the limits (at most 300 lines, each at most 1024 bytes, at most 16384 bytes in all, counted as written, a CRLF being one line end), the result's output is the output's safe text (ANSI SGR stripped, every C0 control but tab, DEL, C1 control, U+FFFD and byte outside UTF-8 shown as \\xHH escapes of its bytes) with LF line ends and one final line end dropped, the result has no overflow note, and sanitizeUnknownForProviderOutput leaves that output unchanged.",
    authority: `${DESCRIPTION}, read for its converse; bash.ts's splitter comment ("support both \\n and \\r\\n"); providerOutputSanitization.ts ("any other string keeps its full length"). ${DECISION}: exactly 300 lines and exactly 16384 bytes pass, bytes counted as written (DQ1 A); a CRLF is one line end shown as LF, a lone CR stays a line end (DQ2 A); bash makes its text safe character by character and counts the limits on raw bytes (DQ4 B). ${ORACLE_LEAD}: the truncate policy of IPC executeBash keeps the decoded text.`,
    limits:
      "The time order of lines across stdout and stderr is not checked: streams switch only after the tool read the previous write, and a line left open at a switch is not generated. Safe text is promised for the result the model sees; the truncate policy of IPC executeBash keeps the decoded text, because its callers parse the output.",
  },
  timeout: 300_000,
  histories: {
    arbitrary: foregroundArb,
    runs: 100,
    fixedSeeds: [1],
    states: withinStates,
    measured: measuredBesides(withinStates),
    constructed: declaring(WITHIN_HISTORIES, withinStates),
  },
  resolve: resolveForeground,
  reached: (plan, _trace, expected) => foregroundReached(plan, expected),
  model: foregroundModel,
  driver: driveForeground,
  check: checkWithin,
  calibrations: [
    {
      name: "a blank line after every CRLF line",
      law: WITHIN,
      history: { constructed: "150 CRLF lines in 1-byte chunks" },
      corrupt: withResult((result) => ({
        ...result,
        output: `${String(result.output).replaceAll("\n", "\n\n")}\n`,
      })),
    },
    {
      name: "the last line missing",
      law: WITHIN,
      history: { constructed: "exactly 300 lines" },
      corrupt: withResult((result) => {
        const output = String(result.output);
        return { ...result, output: output.slice(0, output.lastIndexOf("\n")) };
      }),
    },
  ],
});

const overStates = [
  "over a display limit",
  "a hard stop at a long line",
  "a hard stop at the file limit",
  "a display limit before a hard stop",
  "a hard stop with a keepable line after it in its chunk",
  "an endless command",
];
oracleProperty({
  id: "bash-output-over-a-limit",
  owns: [
    "src/node/services/tools/bash.ts#consumeOutputStream",
    "src/node/services/tools/bash.ts#createLineHandler",
    "src/node/services/tools/bashOutput.ts#safeOutputText",
    "src/node/services/tools/bash.ts#overflowToTempFile",
  ],
  law: {
    statement:
      "For every foreground output over a limit, the result's output is \"\", the note's [OUTPUT OVERFLOW - ...] line names the first limit passed with its line and numbers, and the file at the note's path holds the safe text of the output's first N lines, LF-joined, N being the count the note gives: every line (\"Full output (N lines)\"), unless the note says that reading stopped at line N + 1 and names the hard limit it passed there (a line over 1024 bytes, or a total over 102400 bytes); and the result's truncated gives the note's reason and N.",
    authority: `${DESCRIPTION} ("FAILS with no partial output"), and its note sentence ("the result's note then names the limit and the file that holds the output"). ${DECISION}: when the file is not the full output, the note says where it stopped (line K, which limit) and that the file holds the first N lines (DQ3 A); the limits count raw bytes as written (DQ1 A, DQ4 B). ${ORACLE_LEAD}: the note's "reading stopped" is checked against the command's record of a broken pipe and the bytes it got written, and an endless command writes to a fixed ceiling and marks itself not stopped. ${leadDecision("2026-12-07")}: the result's truncated gives the note's reason and N (TruncatedInfoSchema; BashToolCall.tsx renders it).`,
    limits:
      "The tool may stop reading inside a line that passes a hard limit, so a hard limit's count is any count past the limit up to the whole line's; when two limits pass at one line, the note may name either. That reading stopped is read off the command's own record, not a timing: it may get written the chunk that ends line N + 1 and two more (one when a CR may start a CRLF, one its reader buffers), and an endless command writes at most 1024000 bytes, then exits marked not stopped. The file must keep its output while another call of the stream overflows too.",
  },
  timeout: 300_000,
  histories: {
    arbitrary: foregroundArb,
    runs: 100,
    fixedSeeds: [1],
    states: overStates,
    measured: measuredBesides(overStates),
    constructed: declaring(OVER_HISTORIES, overStates),
  },
  resolve: resolveForeground,
  reached: (plan, _trace, expected) => foregroundReached(plan, expected),
  model: foregroundModel,
  driver: driveForeground,
  check: checkOver,
  calibrations: [
    {
      name: "shows the first 300 lines",
      law: OVER,
      history: { constructed: "400 lines and exit 7" },
      corrupt: withResult((result) => ({
        ...result,
        output: Array.from({ length: 300 }, () => "word ").join("\n"),
      })),
    },
    {
      name: "the tool reads an endless command to its ceiling",
      law: OVER,
      history: { constructed: "endless short lines in 64 KiB chunks, exit 7" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "writer"
            ? {
                ...observation,
                value: { ...(observation.value as WriterRecord), notStopped: true },
              }
            : observation
        ),
    },
    {
      name: "truncated gives another line count than the file",
      law: OVER,
      history: { constructed: "400 lines and exit 7" },
      corrupt: withResult((result) => {
        const truncated = result.truncated as { reason: string; totalLines: number };
        return { ...result, truncated: { ...truncated, totalLines: truncated.totalLines + 1 } };
      }),
    },
    {
      name: "the note claims every line when the file holds the first 5",
      law: OVER,
      history: { constructed: "a 1025-byte line at line 6" },
      corrupt: withResult((result) => ({
        ...result,
        note: `${String(result.note).split("\n")[0]}\n\nFull output (11 lines) saved to <file>`,
      })),
    },
  ],
});

const statusStates = [
  "a failing command",
  "a failing command over a limit",
  "a hard stop at a long line",
];
oracleProperty({
  id: "bash-output-status-is-the-commands",
  owns: [
    "src/node/services/tools/bash.ts#consumeOutputStream",
    "src/node/services/tools/bash.ts#formatResult",
    "src/node/services/tools/bash.ts#overflowToTempFile",
  ],
  law: {
    statement:
      "For every foreground command, overflow or not, the result's exitCode is the status the command exited with, success is true exactly when that status is 0, a failure's error names the status, and when the tool stopped reading at a hard limit the note says the command may have been cut short.",
    authority: `${DESCRIPTION} ("FAILS"); toolDefinitions.ts BashToolSuccessSchema (success has exitCode 0); bash.ts formatResult ("Command exited with code N"). ${DECISION}: after an overflow the result keeps the command's status, and a hard-limit stop says the command may have been cut (DQ5 A).`,
    limits:
      "A command that ignores SIGPIPE is not modeled: the scripted command dies at its next write once the tool closed its streams. Timeouts and aborts are not generated.",
  },
  timeout: 300_000,
  histories: {
    arbitrary: foregroundArb,
    runs: 100,
    fixedSeeds: [1],
    states: statusStates,
    measured: measuredBesides(statusStates),
    constructed: declaring(STATUS_HISTORIES, statusStates),
  },
  resolve: resolveForeground,
  reached: (plan, _trace, expected) => foregroundReached(plan, expected),
  model: foregroundModel,
  driver: driveForeground,
  check: checkStatus,
  calibrations: [
    {
      name: "exit 7 reported as a success",
      law: STATUS,
      history: { constructed: "400 lines and exit 7" },
      corrupt: withResult((result) => {
        const { error: _error, ...rest } = result;
        return { ...rest, success: true, exitCode: 0 };
      }),
    },
  ],
});

const noThrowStates = ["within the limits", "over a display limit", "a hard stop at a long line"];
oracleProperty({
  id: "bash-output-valid-result",
  owns: [
    "src/node/services/tools/bash.ts#formatResult",
    "src/node/services/tools/bash.ts#overflowToTempFile",
  ],
  law: {
    statement:
      "For every foreground script, execute resolves to a value that BashToolResultSchema accepts.",
    authority: "toolDefinitions.ts: the bash tool's resultSchema, BashToolResultSchema.",
    limits: "The wall time is not judged: the driver records it as 0 once it is a number.",
  },
  timeout: 300_000,
  histories: {
    arbitrary: foregroundArb,
    runs: 100,
    fixedSeeds: [1],
    states: noThrowStates,
    measured: measuredBesides(noThrowStates),
    constructed: declaring(
      [WITHIN_HISTORIES[0], OVER_HISTORIES[2], OVER_HISTORIES[7]],
      noThrowStates
    ),
  },
  resolve: resolveForeground,
  reached: (plan, _trace, expected) => foregroundReached(plan, expected),
  model: foregroundModel,
  driver: driveForeground,
  check: checkValidResult,
  calibrations: [
    {
      name: "a success with exit code 7",
      law: NO_THROW,
      history: { constructed: "400 lines and exit 7" },
      corrupt: withResult((result) => ({ ...result, success: true, exitCode: 7 })),
    },
  ],
});

oracleProperty({
  id: "bash-output-background-pages",
  owns: [
    "src/node/services/backgroundProcessManager.ts#takeBackgroundOutputPage",
    "src/node/services/backgroundProcessManager.ts#takeLinesWithinByteCap",
    "src/node/services/backgroundProcessManager.ts#takeLinePastWindow",
    "src/node/services/backgroundProcessManager.ts#pageLineFilter",
    "src/node/services/backgroundProcessManager.ts#nextLineDecision",
    "src/node/services/backgroundProcessManager.ts#formatCappedReadNote",
    "src/node/services/tools/bashTaskReport.ts#formatBashOutputReport",
  ],
  law: {
    statement:
      'For every background output and read timing (after exit, or while the process runs and then after exit), each unfiltered page holds at most 16384 bytes; each capped page\'s note names the call that reads the next part and says whether that part starts a new line or continues this one; joining the pages that way gives the output decoded as UTF-8 with its last "\\n" dropped, blank lines kept; and the task report of each page after exit reads back as its process id, status, exit code and output with trailing whitespace trimmed, inside a fence that no backtick run of the output closes, the report having a fence exactly when that trimmed output is not blank.',
    authority: `backgroundProcessManager.ts takeBackgroundOutputPage ("Nothing is dropped: the raw rest stays unread for the next read") and formatCappedReadNote ("so line-oriented output (JSONL) can be rebuilt exactly"); bashTaskReport.ts ("so literal \`\`\` lines can't terminate the block early"). ${DECISION}: reads after exit keep blank lines, as reads while running do (DQ6 A); the report's trim of trailing whitespace stays (DQ7 B); the background pages at 16384 bytes (DQ8 A). ${leadDecision("2026-12-07")}: a report has a fence exactly when the trimmed output is not blank (bashTaskReport.ts \`args.output.trim().length > 0\`).`,
    limits:
      'Filtered reads and monitors are not checked. A page that is not capped and returns "" may hold no line or one empty line, so both joins are accepted. Pages are decoded text: the safe text of the foreground is not promised here.',
  },
  timeout: 600_000,
  histories: {
    arbitrary: backgroundArb,
    runs: 6,
    fixedSeeds: [1],
    bases: 1,
    states: BACKGROUND_STATES,
    measured: CUT_STATES,
    constructed: [
      {
        name: "600 lines of 80 bytes after exit",
        enters: ["read after exit", "more than a page"],
        build: backgroundBuilt([bgSegment([PIECE.word], 80, END.lf, 600)], AFTER_EXIT, TASK_AWAIT),
      },
      {
        name: "600 lines of 80 bytes while running, read with bash_output",
        enters: ["read while running", "read with bash_output", "more than a page"],
        build: backgroundBuilt(
          [bgSegment([PIECE.cjk], 80, END.lf, 600)],
          WHILE_RUNNING,
          BASH_OUTPUT
        ),
      },
      {
        name: "a 40000-byte line after exit",
        enters: ["read after exit", "a line longer than a page", "more than a page"],
        build: backgroundBuilt([bgSegment([], 40000, END.lf, 1)], AFTER_EXIT, TASK_AWAIT),
      },
      {
        name: "a 20001-byte line of é while running",
        enters: [
          "read while running",
          "a long line of é",
          "a line longer than a page",
          "more than a page",
        ],
        build: backgroundBuilt(
          [bgSegment([PIECE.word], 20001, END.lf, 1, 1)],
          WHILE_RUNNING,
          TASK_AWAIT
        ),
      },
      {
        name: "a 70000-byte line after exit",
        enters: [
          "read after exit",
          "a line longer than the read window",
          "a line longer than a page",
          "more than a page",
        ],
        build: backgroundBuilt(
          [bgSegment([PIECE.word], 70000, END.lf, 1)],
          AFTER_EXIT,
          BASH_OUTPUT
        ),
      },
      {
        name: "blank lines after exit",
        enters: ["read after exit", "blank lines", "no final line end"],
        build: backgroundBuilt(
          [
            bgSegment([PIECE.word], 0, END.lf, 1),
            bgSegment([], 0, END.lf, 3),
            bgSegment([PIECE.word], 0, END.none, 1),
          ],
          AFTER_EXIT,
          TASK_AWAIT
        ),
      },
      {
        name: "a fence and backtick runs after exit",
        enters: ["read after exit", "a fence in the output"],
        build: backgroundBuilt(
          [
            bgSegment([PIECE.fence], 0, END.lf, 1),
            bgSegment(
              [PIECE.word, PIECE.backtick, PIECE.fence, PIECE.space, PIECE.space],
              0,
              END.lf,
              2
            ),
            bgSegment([PIECE.space, PIECE.fence], 0, END.crlf, 1),
          ],
          AFTER_EXIT,
          TASK_AWAIT
        ),
      },
      {
        name: "no final line end while running",
        enters: ["read while running", "no final line end"],
        build: backgroundBuilt(
          [
            bgSegment([PIECE.word], 0, END.lf, 2),
            bgSegment([PIECE.word, PIECE.space], 0, END.none, 1),
          ],
          WHILE_RUNNING,
          BASH_OUTPUT
        ),
      },
      {
        name: "a page-long line and blank lines while running",
        enters: ["read while running", "blank lines", "more than a page"],
        build: backgroundBuilt(
          [
            bgSegment([], 16384, END.lf, 1),
            bgSegment([], 0, END.lf, 2),
            bgSegment([PIECE.word], 0, END.lf, 1),
          ],
          WHILE_RUNNING,
          TASK_AWAIT
        ),
      },
    ],
  },
  resolve: resolveBackground,
  reached: (plan) => backgroundReached(plan),
  model: backgroundModel,
  driver: driveBackground,
  check: checkPages,
  calibrations: [
    {
      name: "a join that loses a split line's tail",
      law: PAGES,
      history: { constructed: "a 40000-byte line after exit" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "pages") return observation;
          const pages = (observation.value as { returned: Page[] }).returned;
          return { ...observation, value: { returned: pages.slice(0, -1) } };
        }),
    },
    {
      name: "a page of 16385 bytes",
      law: PAGES,
      difference: "holds 16385 bytes",
      history: { constructed: "a 40000-byte line after exit" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "pages") return observation;
          const pages = (observation.value as { returned: Page[] }).returned;
          return {
            ...observation,
            value: {
              returned: pages.map((page, index) =>
                index === 0 ? { ...page, output: `${page.output}x` } : page
              ),
            },
          };
        }),
    },
    {
      name: "a report whose ``` line closes the fence",
      law: PAGES,
      history: { constructed: "a fence and backtick runs after exit" },
      corrupt: withReports((report) =>
        report.replace(/^`{4,}text$/m, "```text").replace(/^`{4,}$/m, "```")
      ),
    },
    {
      name: "a report whose fence is not closed",
      law: PAGES,
      history: { constructed: "a fence and backtick runs after exit" },
      corrupt: withReports((report) => report.replace(/\n`{3,}$/, "")),
    },
    {
      name: "an empty fence on a blank output",
      law: PAGES,
      history: { constructed: "600 lines of 80 bytes while running, read with bash_output" },
      corrupt: withReports((report) =>
        report.includes("```") ? report : `${report}\n\n\`\`\`text\n\n\`\`\``
      ),
    },
  ],
});

oracleProperty({
  id: "bash-output-background-cuts",
  owns: [
    "src/node/services/backgroundProcessManager.ts#takeBackgroundOutputPage",
    "src/node/services/backgroundProcessManager.ts#takeLinesWithinByteCap",
    "src/node/services/backgroundProcessManager.ts#takeLinePastWindow",
  ],
  law: {
    statement:
      "For every background output and read timing, a capped page's note says the next part continues the current line only when that line is over 16384 bytes, and the page then holds only that line, as many of its bytes as fit in 16384 without splitting a character.",
    authority: `backgroundProcessManager.ts takeBackgroundOutputPage ("A single line over the byte cap returns its head and leaves its tail as the first unread line") and takeLinesWithinByteCap ("When the first kept line alone is over the cap, its head is shown"). ${leadDecision("2026-12-07")}: a page cuts only a line over a page (L4b).`,
    limits: "Filtered reads and monitors are not checked.",
  },
  timeout: 600_000,
  histories: {
    arbitrary: backgroundArb,
    runs: 4,
    fixedSeeds: [1],
    bases: 1,
    states: CUT_STATES,
    measured: BACKGROUND_STATES,
    constructed: [
      {
        name: "lines of 16383, 16384 and 16385 bytes after exit",
        enters: ["a line of exactly a page", "a line one byte over a page"],
        build: backgroundBuilt(
          [
            bgSegment([], 16383, END.lf, 1),
            bgSegment([], 16384, END.lf, 1),
            bgSegment([], 16385, END.lf, 1),
            bgSegment([PIECE.word], 0, END.lf, 1),
          ],
          AFTER_EXIT,
          TASK_AWAIT
        ),
      },
      {
        name: "a 16384-byte line while running",
        enters: ["a line of exactly a page"],
        build: backgroundBuilt(
          [bgSegment([], 16384, END.lf, 1), bgSegment([PIECE.word], 0, END.lf, 2)],
          WHILE_RUNNING,
          BASH_OUTPUT
        ),
      },
      {
        // A 16385-byte line that ends in a character has 1, 2 or 3 of its bytes before the cut.
        name: "an é, a 中 and an emoji across the cut after exit",
        enters: ["a line one byte over a page", "a character across the cut"],
        build: backgroundBuilt(
          [
            bgSegment([PIECE.word, PIECE.eAcute], 16385, END.lf, 1),
            bgSegment([PIECE.cjk], 16385, END.lf, 1),
            bgSegment([PIECE.emoji], 16385, END.lf, 1),
            bgSegment([PIECE.word], 0, END.lf, 1),
          ],
          AFTER_EXIT,
          TASK_AWAIT
        ),
      },
      {
        // A CR-only progress line of 65540 bytes, the shape of seed 703533985: the running read
        // gives its first 16384 bytes, then an empty page, and the exited reads give the rest.
        name: "65540 bytes of CR-ended progress while running",
        enters: ["an unended line over the read window while running"],
        build: backgroundBuilt(
          [bgSegment([], 16383, END.cr, 4), bgSegment([], 1, END.cr, 2)],
          WHILE_RUNNING,
          TASK_AWAIT
        ),
      },
      {
        name: "a 16384-byte line, then a line with no end, while running",
        enters: ["a line of exactly a page"],
        build: backgroundBuilt(
          [bgSegment([], 16384, END.lf, 1), bgSegment([PIECE.word], 0, END.none, 1)],
          WHILE_RUNNING,
          TASK_AWAIT
        ),
      },
      {
        name: "a 16385-byte line and an emoji across the cut while running",
        enters: ["a line one byte over a page", "a character across the cut"],
        build: backgroundBuilt(
          [bgSegment([], 16385, END.lf, 1), bgSegment([PIECE.emoji], 16385, END.lf, 1)],
          WHILE_RUNNING,
          TASK_AWAIT
        ),
      },
    ],
  },
  resolve: resolveBackground,
  reached: (plan) => backgroundReached(plan),
  model: backgroundModel,
  driver: driveBackground,
  check: checkCuts,
  calibrations: [
    {
      // The shape of the mutant that reads every window as one line (`raw.includes("\n")`).
      name: "a page cut inside lines that fit",
      law: CUTS,
      history: { constructed: "lines of 16383, 16384 and 16385 bytes after exit" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "pages") return observation;
          const pages = (observation.value as { returned: Page[] }).returned;
          const continued = pages.find((page) =>
            (page.note ?? "").includes("continues the current line")
          );
          return {
            ...observation,
            value: {
              returned: pages.map((page, index) =>
                index === 0 && continued !== undefined
                  ? {
                      ...page,
                      output: `${page.output.slice(0, 8000)}\n${page.output.slice(8001)}`,
                      note: continued.note,
                    }
                  : page
              ),
            },
          };
        }),
    },
    {
      // The shape of the page-size edge mutants: a line of exactly a page cut at its end.
      name: "a line of exactly a page cut at its end",
      law: CUTS,
      history: { constructed: "a 16384-byte line while running" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "pages") return observation;
          const pages = (observation.value as { returned: Page[] }).returned;
          return {
            ...observation,
            value: {
              returned: pages.map((page, index) => {
                if (index === 0) {
                  const note = (page.note ?? "").replace(
                    "starts a new line",
                    "continues the current line"
                  );
                  return { ...page, note };
                }
                // The cut line's empty tail opens the next part, so the pages still join.
                return index === 1 ? { ...page, output: `\n${page.output}` } : page;
              }),
            },
          };
        }),
    },
    {
      // The page after the cut is empty, as a running read gives it, and the next line follows:
      // a check that read the line on past the empty page would measure 16388 bytes.
      name: "a cut of a line that fits, across an empty running page",
      law: CUTS,
      difference: "cuts a line of 16384 bytes",
      history: { constructed: "a 16384-byte line, then a line with no end, while running" },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== "pages") return observation;
          const [first, ...rest] = (observation.value as { returned: Page[] }).returned;
          const note = `Read the next part with ${NEXT_CALL.task_await}. The next part continues the current line.`;
          const empty = { ...first, output: "", note: null };
          return { ...observation, value: { returned: [{ ...first, note }, empty, ...rest] } };
        }),
    },
  ],
});

oracleProperty({
  id: "bash-output-background-stopped",
  owns: ["src/node/services/tools/bashTaskReport.ts#formatBashOutputReport"],
  law: {
    statement:
      "For every background process stopped before exit, its report names the status, and shows an exit code only when the process has one, and then the one its read returned.",
    authority: `bashTaskReport.ts formatBashOutputReport and the status and exitCode fields of the read it reports (backgroundProcessManager.ts getOutput). ${leadDecision("2026-12-07")}: a stopped process's report (the stopped-before-exit law).`,
    limits:
      "The output and pages of a stopped process are not judged (its shell may add a job-control line), and its output stays within one page. A process has no exit code only when the kill command fails, which the histories do with a runtime whose kill command throws, as a lost remote transport does.",
  },
  timeout: 300_000,
  histories: {
    arbitrary: stoppedArb,
    runs: 2,
    fixedSeeds: [1],
    bases: 1,
    states: STOPPED_STATES,
    measured: ["read with bash_output"],
    constructed: [
      {
        name: "two lines and a blank line, killed",
        enters: ["stopped by a kill"],
        build: stoppedBuilt(
          [bgSegment([PIECE.word], 0, END.lf, 2), bgSegment([], 0, END.lf, 1)],
          0,
          0,
          TASK_AWAIT
        ),
      },
      {
        name: "a TERM trap that exits 3, read with bash_output",
        enters: ["stopped by its own TERM trap"],
        build: stoppedBuilt([bgSegment([PIECE.word], 0, END.lf, 1)], 1, 0, BASH_OUTPUT),
      },
      {
        name: "no output, killed",
        enters: ["stopped by a kill", "no output"],
        build: stoppedBuilt([], 0, 0, TASK_AWAIT),
      },
      {
        name: "a kill that fails",
        enters: ["a kill that fails"],
        build: stoppedBuilt([bgSegment([PIECE.word], 0, END.lf, 1)], 0, 1, TASK_AWAIT),
      },
    ],
  },
  resolve: resolveStopped,
  reached: (plan) => stoppedReached(plan),
  model: stoppedModel,
  driver: driveStopped,
  check: checkStopped,
  calibrations: [
    {
      name: "a report that shows exit code 0 for a killed process",
      law: STOPPED,
      history: { constructed: "two lines and a blank line, killed" },
      corrupt: withReports((report) => report.replace(/^exitCode: .*$/m, "exitCode: 0")),
    },
    {
      name: "a report that shows an exit code the process does not have",
      law: STOPPED,
      history: { constructed: "a kill that fails" },
      corrupt: withReports((report) =>
        report.replace(/^(status: .*)$/m, "$1\nexitCode: undefined")
      ),
    },
  ],
});
