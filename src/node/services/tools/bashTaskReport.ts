function getMarkdownCodeFenceDelimiter(output: string): string {
  // Pick a fence longer than any run of backticks in the output so literal ``` lines
  // can't terminate the block early (and lose the remaining output when re-parsing).
  const longestBacktickRun = (output.match(/`+/g) ?? []).reduce(
    (longest, run) => Math.max(longest, run.length),
    0
  );
  return "`".repeat(Math.max(3, longestBacktickRun + 1));
}
export function formatBashOutputReport(args: {
  processId: string;
  jobsOnly?: boolean;
  status: string;
  exitCode?: number;
  output: string;
}): string {
  const lines: string[] = [];

  lines.push(`### Bash ${args.jobsOnly ? "job" : "task"}: ${args.processId}`);
  lines.push("");

  lines.push(`status: ${args.status}`);
  if (args.exitCode !== undefined) {
    lines.push(`exitCode: ${args.exitCode}`);
  }

  if (args.output.trim().length > 0) {
    const trimmedOutput = args.output.trimEnd();
    const fence = getMarkdownCodeFenceDelimiter(trimmedOutput);

    lines.push("");
    lines.push(`${fence}text`);
    lines.push(trimmedOutput);
    lines.push(fence);
  }

  return lines.join("\n");
}
