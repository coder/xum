// Tear property test of the task report of a background read, ported from the pages and stopped
// laws of tests/oracles/bashOutputLimits.oracle.ts: a report reads back as its fields.
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { formatBashOutputReport } from "./bashTaskReport";

/**
 * A report read back: its header fields, and the text inside its fence, which ends at the first
 * line CommonMark reads as a closing fence (up to three spaces, at least as many backticks as the
 * opening fence, then only spaces or tabs).
 */
function readReport(report: string) {
  const lines = report.split("\n");
  const processId = /^### Bash task: (.*)$/.exec(lines[0] ?? "")?.[1];
  const status = /^status: (.*)$/.exec(lines[2] ?? "")?.[1];
  const exitCode = /^exitCode: (.*)$/.exec(lines[3] ?? "")?.[1];
  const open = lines.findIndex((line) => /^`{3,}text$/.test(line));
  if (open < 0) {
    return { processId, status, exitCode, fenced: undefined, closed: false, afterFence: "" };
  }
  const fence = (/^(`+)/.exec(lines[open]) ?? ["", ""])[1].length;
  const close = lines.findIndex((line, index) => {
    const closing = index > open ? /^ {0,3}(`+)[ \t]*$/.exec(line) : null;
    return closing !== null && closing[1].length >= fence;
  });
  const end = close < 0 ? lines.length : close;
  return {
    processId,
    status,
    exitCode,
    fenced: lines.slice(open + 1, end).join("\n"),
    closed: close >= 0,
    afterFence: lines.slice(end + 1).join("\n"),
  };
}

// Output made of words, backtick runs (fences of three and more among them), spaces, tabs and line
// ends, so fences inside the output, blank outputs and trailing whitespace come up often.
const outputGen = gen.stringOf(
  gen.constantFrom("word", "é", "`", "``", "```", "````", "`````", " ", "   ", "\t", "\n", "\r\n"),
  { maxLength: 24 }
);

propTest(
  "a task report reads back as its process, status, exit code and trimmed output",
  { seed: 1, maxRuns: 300 },
  property(
    gen.constantFrom("bash_1", "proc-7"),
    gen.constantFrom("running", "exited", "killed", "failed", "interrupted"),
    gen.option(gen.int(-1, 255)),
    outputGen,
    (processId, status, exitCode, output) => {
      const read = readReport(
        formatBashOutputReport({ processId, status, exitCode: exitCode ?? undefined, output })
      );
      // bashTaskReport.ts formatBashOutputReport; decision by Thomas Kosiewski, 2026-12-07: a
      // stopped process's report shows an exit code only when the process has one, and then the
      // one its read returned.
      expect(read.processId, "the report names its process").toBe(processId);
      expect(read.status, "the report gives the read's status").toBe(status);
      expect(read.exitCode, "the report shows the exit code the read has, or none").toBe(
        exitCode === null ? undefined : String(exitCode)
      );
      // Decision 2026-12-07: a fence exactly when the trimmed output is not blank (DQ7 B keeps
      // the trim); bashTaskReport.ts: "so literal ``` lines can't terminate the block early".
      const blank = output.trim() === "";
      expect(read.fenced === undefined, "a fence exactly when the output is not blank").toBe(blank);
      if (blank) return;
      expect(read.closed, "the report's fence is closed").toBe(true);
      expect(read.fenced, "the fence holds the output with trailing whitespace trimmed").toBe(
        output.trimEnd()
      );
      expect(read.afterFence, "the fence closes only at the report's end").toBe("");
    }
  )
    .example(["bash_1", "killed", null, "two\nlines\n\n"])
    .example(["bash_1", "exited", 0, "```\nword ` ```  \n  ```\r\n"])
    .example(["bash_1", "exited", 3, "   \n\t"])
);
