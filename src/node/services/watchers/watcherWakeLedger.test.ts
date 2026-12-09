import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { spawnProcess } from "@/node/services/backgroundProcessExecutor";
import { cutLine } from "@/node/services/monitorLineCut";

import { WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";
import { fileOutput } from "./watcherReconciler.testHarness";
import { addOwedWake, matchedDigest, newWake, readMatchedLines } from "./watcherWakeLedger";
import type { WatcherRecord, WatcherSpec, WatchersFile } from "./watcherStore";
import {
  buildWatcherWakeMetadata,
  buildWatcherWakePrompt,
  WATCHER_OUTPUT_TOOL_NAME,
} from "./watcherWakePrompt";

let outputDir: string;

beforeEach(async () => {
  outputDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watcher-wake-ledger-"));
});

afterEach(async () => {
  await fsPromises.rm(outputDir, { recursive: true, force: true });
});

function spec(filter: string): WatcherSpec {
  return {
    scriptFile: "0123456789abcdef.sh",
    cwd: outputDir,
    everySecs: 600,
    monitor: { filter, filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    wake: { context: "reset" },
    expiresAt: null,
    wakeCapPerDay: 24,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

async function matched(output: string, filter: string): Promise<string[]> {
  await fsPromises.writeFile(path.join(outputDir, "output.log"), output);
  return readMatchedLines(fileOutput(outputDir), spec(filter));
}

test("a scheduled check matches and digests its lines as the streaming monitor sees them, without colors or CR", async () => {
  const plain = await matched("FAIL\nok\n", "^FAIL$");
  const formatted = await matched("\u001b[31mFAIL\u001b[0m\nFAIL\r\nok\r\n", "^FAIL$");

  expect(formatted).toEqual(["FAIL", "FAIL"]);
  expect(matchedDigest(formatted.slice(1))).toBe(matchedDigest(plain));
});

test("the output tail never matches the cut-off end of a line as a whole line", async () => {
  const tailBytes = 256 * 1024;
  // The tail starts four bytes in, at "FAIL" of "not FAIL".
  const output = `not FAIL\n${"y".repeat(tailBytes + 4 - 10)}\n`;

  expect(await matched(output, "^FAIL$")).toEqual([]);
  expect(await matched(`${output}FAIL\n`, "^FAIL$")).toEqual(["FAIL"]);
});

test("a scheduled check tests its filter against only the start of each line, as the monitor does", async () => {
  const pastTheCap = `${"x".repeat(WATCHER_FILTER_LINE_MAX_CHARS)}FAIL`;

  expect(await matched(`${pastTheCap}\nFAIL in reach\n`, "FAIL")).toEqual(["FAIL in reach"]);
});

test("a wake keeps as much of a long line as the filter tested, so its match stays visible, and marks the cut", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const record: WatcherRecord = {
    name: "ci",
    spec: spec("FAIL"),
    status: {
      state: "active",
      generation: 1,
      nextRunAt: "2026-12-01T00:00:00.000Z",
      failures: 0,
      wakeTimes: [],
      wakes: 0,
      matches: 0,
    },
  };
  const line = `${"x".repeat(3000)}FAIL${"y".repeat(2000)}`;

  addOwedWake(file, record, "match", [line], { extraDropped: 0, offered: new Set(), now: 0 });

  expect(file.wakes[0].lines).toEqual([cutLine(line, WATCHER_FILTER_LINE_MAX_CHARS)]);
});

test("a match owed from an earlier run keeps its run; one from the same run merges", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const inRun = (generation: number): WatcherRecord => ({
    name: "ci",
    spec: spec("FAIL"),
    status: {
      state: "active",
      generation,
      nextRunAt: "2026-12-01T00:00:00.000Z",
      failures: 0,
      wakeTimes: [],
      wakes: 0,
      matches: 0,
    },
  });
  const owe = (generation: number, line: string) =>
    addOwedWake(file, inRun(generation), "match", [line], {
      extraDropped: 0,
      offered: new Set(),
      now: 0,
    });

  owe(1, "FAIL a");
  owe(2, "FAIL b");
  owe(2, "FAIL c");

  expect(file.wakes.map((wake) => ({ run: wake.run, lines: wake.lines }))).toEqual([
    { run: 1, lines: ["FAIL a"] },
    { run: 2, lines: ["FAIL b", "FAIL c"] },
  ]);
});

test("a busy workspace's owed wakes stay bounded however many runs match, and count every dropped line", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const runs = 10_000;
  for (let generation = 1; generation <= runs; generation++) {
    const record: WatcherRecord = {
      name: "ci",
      spec: spec("FAIL"),
      status: {
        state: "active",
        generation,
        nextRunAt: "2026-12-01T00:00:00.000Z",
        failures: 0,
        wakeTimes: [],
        wakes: 0,
        matches: 0,
      },
    };
    addOwedWake(file, record, "match", [`FAIL run ${generation}`], {
      extraDropped: 0,
      offered: new Set(),
      now: 0,
    });
  }

  const kept = file.wakes.reduce((total, wake) => total + wake.lines.length, 0);
  const dropped = file.wakes.reduce((total, wake) => total + wake.dropped, 0);
  expect({ kept, dropped }).toEqual({ kept: 200, dropped: runs - 200 });
  expect(file.wakes.at(-1)?.lines).toEqual([`FAIL run ${runs}`]);
  expect(file.wakes.length).toBeLessThanOrEqual(201);
  expect(buildWatcherWakePrompt(file.wakes).length).toBeLessThan(100_000);
});

test("a wake that counts the dropped lines of earlier runs names the first of them", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const owe = (generation: number, line: string) =>
    addOwedWake(
      file,
      {
        name: "ci",
        spec: spec("FAIL"),
        status: {
          state: "active",
          generation,
          nextRunAt: "2026-12-01T00:00:00.000Z",
          failures: 0,
          wakeTimes: [],
          wakes: 0,
          matches: 0,
        },
      },
      "match",
      [line],
      { extraDropped: 0, offered: new Set(), now: 0 }
    );
  for (let generation = 1; generation <= 201; generation++) owe(generation, `FAIL ${generation}`);
  owe(201, "FAIL again");

  const newest = file.wakes.at(-1);
  expect({ firstRun: newest?.firstRun, run: newest?.run, dropped: newest?.dropped }).toEqual({
    firstRun: 1,
    run: 201,
    dropped: 2,
  });
  expect(buildWatcherWakeMetadata(file.wakes).watcherOutput?.at(-1)).toMatchObject({
    firstRun: 1,
    run: 201,
  });
  expect(file.wakes.find((wake) => wake.run === 3)?.firstRun).toBeUndefined();
});

test("a wake that kept none of its lines does not point the model at them", () => {
  const record: WatcherRecord = {
    name: "ci",
    spec: spec("FAIL"),
    status: {
      state: "active",
      generation: 1,
      nextRunAt: "2026-12-01T00:00:00.000Z",
      failures: 0,
      wakeTimes: [],
      wakes: 0,
      matches: 0,
    },
  };

  expect(buildWatcherWakePrompt([newWake(record, "match", [], 0, { dropped: 3 })])).not.toContain(
    WATCHER_OUTPUT_TOOL_NAME
  );
  expect(buildWatcherWakePrompt([newWake(record, "match", ["FAIL"], 0, {})])).toContain(
    WATCHER_OUTPUT_TOOL_NAME
  );
});

test("a busy workspace's owed line text stays within one prompt's budget, dropping whole oldest lines", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const lineOf = (n: number) =>
    `${"x".repeat(3000)}FAIL ${n} ${"y".repeat(WATCHER_FILTER_LINE_MAX_CHARS)}`.slice(
      0,
      WATCHER_FILTER_LINE_MAX_CHARS
    );
  const owed: string[] = [];
  for (let generation = 1; generation <= 20; generation++) {
    for (const name of ["ci", "deploy"]) {
      const record: WatcherRecord = {
        name,
        spec: spec("FAIL"),
        status: {
          state: "active",
          generation,
          nextRunAt: "2026-12-01T00:00:00.000Z",
          failures: 0,
          wakeTimes: [],
          wakes: 0,
          matches: 0,
        },
      };
      const lines = [lineOf(owed.length), lineOf(owed.length + 1)];
      owed.push(...lines);
      addOwedWake(file, record, "match", lines, { extraDropped: 0, offered: new Set(), now: 0 });
    }
  }

  const kept = file.wakes.flatMap((wake) => wake.lines);
  const dropped = file.wakes.reduce((total, wake) => total + wake.dropped, 0);
  expect(kept.join("").length).toBeLessThanOrEqual(32 * 1024);
  expect(kept).toEqual(owed.slice(-kept.length));
  expect({ kept: kept.length, dropped }).toEqual({ kept: 8, dropped: owed.length - 8 });
  expect(buildWatcherWakePrompt(file.wakes).length).toBeLessThan(40 * 1024);
});

test("a new match of a run whose older lines were owed counts as the newest owed output", () => {
  const file: WatchersFile = { version: 1, watchers: [], wakes: [] };
  const lineOf = (label: string) => `FAIL ${label} `.padEnd(WATCHER_FILTER_LINE_MAX_CHARS, "x");
  const owe = (name: string, lines: string[]) =>
    addOwedWake(
      file,
      {
        name,
        spec: spec("FAIL"),
        status: {
          state: "active",
          generation: 1,
          nextRunAt: "2026-12-01T00:00:00.000Z",
          failures: 0,
          wakeTimes: [],
          wakes: 0,
          matches: 0,
        },
      },
      "match",
      lines,
      { extraDropped: 0, offered: new Set(), now: 0 }
    );
  const owed: string[] = [];
  const oweLines = (name: string, labels: string[]) => {
    const lines = labels.map(lineOf);
    owed.push(...lines);
    owe(name, lines);
  };

  // A matches, B fills the line text budget, then A's same run matches again.
  oweLines("a", ["a1"]);
  oweLines("b", ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]);
  oweLines("a", ["a2"]);

  const kept = file.wakes.flatMap((wake) => wake.lines);
  expect(kept).toContain(lineOf("a2"));
  expect(kept).toEqual(owed.slice(-kept.length));
});

test("a scheduled check never reads a host file that its output.log links to", async () => {
  const secret = path.join(outputDir, "secret.txt");
  await fsPromises.writeFile(secret, "FAIL host secret\n");
  const result = await spawnProcess(new LocalRuntime(process.cwd()), "echo 'FAIL own line'", {
    cwd: process.cwd(),
    workspaceId: `watcher-ledger-${randomUUID()}`,
    processId: "scheduled-check",
  });
  if (!result.success) throw new Error(result.error);
  const handle = result.handle;
  try {
    while ((await handle.getExitCode()) == null) await Bun.sleep(10);
    const read = () => readMatchedLines(handle, spec("FAIL"));
    expect(await read()).toEqual(["FAIL own line"]);

    const log = path.join(handle.outputDir, "output.log");
    await fsPromises.rm(log);
    await fsPromises.symlink(secret, log);
    expect(await read()).toEqual([]);
  } finally {
    await handle.dispose();
    await fsPromises.rm(handle.outputDir, { recursive: true, force: true });
  }
});
