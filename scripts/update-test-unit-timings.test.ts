// Tests for scripts/update-test-unit-timings.ts.
//
// Runs in CI's unit lane (scripts/test-unit-ci.sh); locally:
// bun test ./scripts/update-test-unit-timings.test.ts
import { expect, test } from "bun:test";
import { fileSecondsFromJobLog, formatTimings } from "./update-test-unit-timings";

test("times a file from its line to the next file or the end of its process", () => {
  const at = (time: string, text: string) =>
    `Test / Unit (1/6)\tUNKNOWN STEP\t2026-12-10T04:${time}Z ${text}`;
  const log = [
    at("51:00.5000000", "##[group]Run make test-unit-ci"),
    at("51:01.0000000", "##[group]src/a.test.ts:"),
    at("51:01.2000000", "(pass) a > works"),
    at("51:03.5000000", "##[group]src/b.test.tsx:"),
    at("51:04.0000000", "Ran 2 tests across 2 files. [3.00s]"),
    // No file is running here, so the wait for the next process counts for none.
    at("52:00.0000000", "##[group]src/a.test.ts:"),
    at("52:01.0000000", "Ran 1 test across 1 file. [1.00s]"),
  ].join("\n");

  expect([...fileSecondsFromJobLog(log)]).toEqual([
    ["src/a.test.ts", 2.5],
    ["src/b.test.tsx", 0.5],
  ]);
});

test("lists only the lane's slow files", () => {
  const seconds = new Map([
    ["src/slow.test.ts", 12.4],
    ["scripts/tool.test.ts", 5],
    ["src/a.test.ts", 1],
    ["src/b.test.ts", 2],
    ["src/deleted.test.ts", 90],
  ]);
  const lane = [
    "src/slow.test.ts",
    "scripts/tool.test.ts",
    "src/a.test.ts",
    "src/b.test.ts",
    "src/untimed.test.ts",
  ];

  const rows = formatTimings(seconds, lane)
    .split("\n")
    .filter((line) => !line.startsWith("#"));

  expect(rows).toEqual(["5\tscripts/tool.test.ts", "12\tsrc/slow.test.ts", ""]);
});
