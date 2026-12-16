// Tear property tests of a background command's pages and task reports, ported from
// tests/oracles/bashOutputLimits.oracle.ts. Each generated output is written by a real process
// under a real BackgroundProcessManager, started by the bash tool and read the way the model is
// told to: after exit, or while the process waits on a gate file and then after exit, with
// task_await's or bash_output's reads, the next page while a page's note says so.
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import { BackgroundProcessManager } from "./backgroundProcessManager";
import { nodeSessionLocks } from "./sessionLocks/nodeSessionLocks";
import { createBashTool } from "./tools/bash";

// Decision by Thomas Kosiewski (GitHub ThomasK33), 2026-12-06: background pages hold 16384 bytes
// (DQ8 A). Restated, not imported: the test shares no constant with production.
const PAGE_BYTES = 16384;
/** The most bytes an output holds, so a case reads a bounded number of pages. */
const MAX_OUTPUT_BYTES = 300_000;
/** Every loop and wait is bounded, so a read that never ends fails its case instead of hanging. */
const MAX_PAGES = 100;
const WAIT_MS = 15_000;

type Bytes = readonly number[];
const ascii = (text: string): Bytes => Array.from(text, (char) => char.charCodeAt(0));

/** Line pieces: text, multi-byte characters, controls, bytes outside UTF-8, fences and spaces. */
const PIECES: readonly Bytes[] = [
  ascii("word "),
  [0xc3, 0xa9], // é
  [0xf0, 0x9f, 0x98, 0x80], // 😀
  [0xe4, 0xb8, 0xad], // 中
  ascii("\t"),
  ascii("\x1b[1;32m"),
  [0x00],
  [0xff],
  [0xf0, 0x9f], // a truncated emoji
  ascii("```"),
  ascii("`"),
  ascii(" "),
];
const P = { word: 0, eAcute: 1, emoji: 2, cjk: 3, fence: 9, backtick: 10, space: 11 } as const;
const END_BYTES: readonly Bytes[] = [[0x0a], [0x0d, 0x0a], [0x0d], []];
const END = { lf: 0, crlf: 1, cr: 2, none: 3 } as const;

interface Segment {
  pieces: number[];
  size: number;
  end: number;
  repeat: number;
  /** 1: padded with "é" (two bytes each), so a cut can fall inside a character. */
  pad: number;
}
type Timing = "after exit" | "while running";
type Reader = "task_await" | "bash_output";

const segmentGen = gen.record({
  pieces: gen.array(gen.int(0, PIECES.length - 1), { maxLength: 6 }),
  // Short lines, or lines at a page's edges, past a page with "é" across the cut, past the window.
  size: gen.frequency([
    [3, gen.int(0, 80)],
    [1, gen.constantFrom(16383, 16384, 16385, 20001, 40000, 70000)],
  ]),
  end: gen.int(0, END_BYTES.length - 1),
  repeat: gen.frequency([
    [4, gen.int(1, 4)],
    [1, gen.constantFrom(150, 300, 600)],
  ]),
  pad: gen.int(0, 1),
});
const timingGen = gen.constantFrom<Timing>("after exit", "while running");
const readerGen = gen.constantFrom<Reader>("task_await", "bash_output");

function lineOf(segment: Segment): number[] {
  const body = segment.pieces.flatMap((piece) => [...PIECES[piece]]);
  const pad = Math.max(0, segment.size - body.length);
  const padding =
    segment.pad === 1
      ? [
          ...Array.from({ length: Math.floor(pad / 2) }, () => [0xc3, 0xa9]).flat(),
          ...ascii("x".repeat(pad % 2)),
        ]
      : ascii("x".repeat(pad));
  return [...padding, ...body, ...END_BYTES[segment.end]];
}

function bytesOf(segments: readonly Segment[]): number[] {
  const bytes: number[] = [];
  for (const segment of segments) {
    const line = lineOf(segment);
    const room = Math.floor((MAX_OUTPUT_BYTES - bytes.length) / Math.max(line.length, 1));
    for (let copy = 0; copy < Math.min(segment.repeat, room); copy++) bytes.push(...line);
  }
  return bytes;
}

const decoder = new TextDecoder();
const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");

interface Page {
  phase: "running" | "exited";
  output: string;
  status: string;
  exitCode: number | null;
  note: string | null;
}

function bounded<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), WAIT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitForFile(filePath: string, nonEmpty: boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const content = await fsPromises.readFile(filePath, "utf8").catch(() => undefined);
    if (content !== undefined && (!nonEmpty || content.trim() !== "")) return;
    if (Date.now() > deadline) throw new Error(`${filePath} did not appear`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Reads pages the way the model is told to: the next one while a page's note says to. */
async function readPages(
  manager: BackgroundProcessManager,
  processId: string,
  workspaceId: string,
  reader: Reader,
  phase: Page["phase"]
): Promise<Page[]> {
  const pages: Page[] = [];
  for (let read = 0; read < MAX_PAGES; read++) {
    const got = await bounded(
      manager.getOutput(processId, undefined, undefined, 0, undefined, workspaceId, reader),
      "getOutput"
    );
    expect(got.success, "a read succeeds").toBe(true);
    if (!got.success) return pages;
    const note = got.note === undefined ? null : got.note.replaceAll(processId, "<id>");
    pages.push({
      phase,
      output: got.output,
      status: got.status,
      exitCode: got.exitCode ?? null,
      note,
    });
    if (!note?.includes("Read the next part with")) return pages;
  }
  throw new Error(`more than ${MAX_PAGES} pages`);
}

/**
 * A real background process started by the bash tool; `payload` is written to `<root>/payload` for
 * the script to copy, and `run` gets the process id and its manager.
 */
async function withProcess<T>(
  script: (root: string) => string,
  run: (process: {
    root: string;
    manager: BackgroundProcessManager;
    processId: string;
    workspaceId: string;
    outputDir: string;
  }) => Promise<T>,
  payload: Bytes
): Promise<T> {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "tear-bash-bg-"));
  const workspaceId = `tear-bg-${path.basename(root)}`;
  const manager = new BackgroundProcessManager(path.join(root, "bg"));
  let exitCodeFile: string | undefined;
  try {
    await fsPromises.writeFile(path.join(root, "payload"), Uint8Array.from(payload));
    const tool = createBashTool({
      cwd: root,
      runtime: new LocalRuntime(root),
      runtimeTempDir: root,
      sessionLocks: nodeSessionLocks,
      workspaceId,
      workspaceSessionDir: root,
      backgroundProcessManager: manager,
      trusted: true,
    });
    const started = (await bounded(
      Promise.resolve(
        tool.execute?.(
          {
            script: script(root),
            run_in_background: true,
            display_name: "payload",
            timeout_secs: 60,
          },
          { toolCallId: "tear-bg-call", messages: [], context: undefined }
        )
      ),
      "execute"
    )) as Record<string, unknown> | undefined;
    const processId = started?.backgroundProcessId;
    if (typeof processId !== "string")
      throw new Error(`no background process: ${JSON.stringify(started)}`);
    const proc = await manager.getProcess(processId);
    if (proc === null) throw new Error(`process ${processId} is not registered`);
    exitCodeFile = path.join(proc.outputDir, "exit_code");
    return await run({ root, manager, processId, workspaceId, outputDir: proc.outputDir });
  } finally {
    // A running process waits on the gate: open it, so the process ends before its directory goes.
    await fsPromises.writeFile(path.join(root, "gate"), "");
    if (exitCodeFile !== undefined) await waitForFile(exitCodeFile, true).catch(() => undefined);
    await manager.cleanup(workspaceId);
    await fsPromises.rm(root, { recursive: true, force: true });
  }
}

const NEXT_CALL: Record<Reader, string> = {
  task_await: 'task_await(task_ids: ["bash:<id>"], timeout_secs: 0)',
  bash_output: 'bash_output(process_id: "<id>", timeout_secs: 0)',
};

/** A capped page's note: the call it names, and how the next part joins this one. */
function readNextPart(note: string | null): { call: string; join: string } | undefined {
  const match =
    /Read the next part with (.+)\. The next part (starts a new line|continues the current line)\./.exec(
      note ?? ""
    );
  if (match === null) return undefined;
  return { call: match[1], join: match[2] === "starts a new line" ? "\n" : "" };
}

interface Reading {
  text: string;
  /** Where each page's output ends in `text`. */
  ends: number[];
}

/**
 * Every way the pages can join. A capped page's note says how the next part joins; a page that is
 * not capped ends at a line end, but one that returns "" may hold no line or one empty line, and
 * its note does not say which, so both readings stay.
 */
function readings(pages: readonly Page[]): Reading[] {
  let all: Array<Reading & { join: string | null }> = [{ text: "", ends: [], join: null }];
  for (const page of pages) {
    const next = readNextPart(page.note);
    const took = all.map((reading) => {
      const text = reading.text + (reading.join ?? "") + page.output;
      return { text, ends: [...reading.ends, text.length], join: next?.join ?? "\n" };
    });
    const heldNoLine = all.map((reading) => ({
      ...reading,
      ends: [...reading.ends, reading.text.length],
    }));
    all = page.output === "" && next === undefined ? [...heldNoLine, ...took] : took;
  }
  return all;
}

/**
 * Background pages rebuild the output (takeBackgroundOutputPage, "Nothing is dropped: the raw rest
 * stays unread for the next read"; formatCappedReadNote, "so line-oriented output (JSONL) can be
 * rebuilt exactly"; DQ6 A, DQ8 A): each page holds at most 16384 bytes, each capped page names
 * the next call for its reader, and the pages join to the decoded output with its last "\n"
 * dropped, blank lines kept. The task report of each page is judged in tools/bashTaskReport.tear.test.ts.
 */
function checkPages(pages: readonly Page[], reader: Reader, expected: string) {
  for (const page of pages) {
    expect(utf8Length(page.output) <= PAGE_BYTES, "each page holds at most a page").toBe(true);
    const next = readNextPart(page.note);
    if (next !== undefined)
      expect(next.call, "each capped page names the next call for its reader").toBe(
        NEXT_CALL[reader]
      );
  }
  const joins = new Set(readings(pages).map((reading) => reading.text));
  expect(joins.has(expected), "the pages join to the output").toBe(true);
}

/**
 * A page cuts only a line over a page (takeBackgroundOutputPage, "A single line over the byte cap
 * returns its head and leaves its tail as the first unread line"; decision 2026-12-07, L4b): a page
 * whose note says the next part continues the current line holds no line end, the line it cuts is
 * over a page, and it holds as much of that line as fits without splitting a character. The line
 * is measured in the output at the page's end in every join that gives the output (a running read
 * can hold a split line's rest back and return an empty page, #8363).
 */
function checkCuts(pages: readonly Page[], expected: string) {
  const matching = readings(pages).filter((reading) => reading.text === expected);
  for (const [index, page] of pages.entries()) {
    if (readNextPart(page.note)?.join !== "") continue;
    expect(page.output.includes("\n"), "a page that continues its line holds no line end").toBe(
      false
    );
    const faults = matching.map((reading) => cutFault(expected, reading.ends[index], page.output));
    expect(
      faults.length > 0 && faults.every((fault) => fault !== undefined) ? faults[0] : undefined,
      "a page cuts only a line over a page, as late as fits"
    ).toBeUndefined();
  }
}

function cutFault(output: string, at: number, part: string): string | undefined {
  const end = output.indexOf("\n", at);
  const line = output.slice(output.lastIndexOf("\n", at - 1) + 1, end < 0 ? output.length : end);
  if (utf8Length(line) <= PAGE_BYTES)
    return `cuts a line of ${utf8Length(line)} bytes, which fits a page`;
  const next = output.codePointAt(at);
  if (next === undefined) return undefined;
  return utf8Length(part) + utf8Length(String.fromCodePoint(next)) <= PAGE_BYTES
    ? `holds ${utf8Length(part)} bytes of its line, and the next character would fit`
    : undefined;
}

async function judgePages(segments: Segment[], timing: Timing, reader: Reader): Promise<void> {
  const bytes = bytesOf(segments);
  // Background reads end lines at LF only, and decode the bytes as UTF-8.
  const expected = decoder.decode(Uint8Array.from(bytes)).replace(/\n$/, "");
  await withProcess(
    (root) => {
      const payload = `dd if='${path.join(root, "payload")}' status=none`;
      return timing === "after exit"
        ? payload
        : `${payload}; : > '${path.join(root, "written")}'; while [ ! -e '${path.join(root, "gate")}' ]; do sleep 0.01; done`;
    },
    async ({ root, manager, processId, workspaceId, outputDir }) => {
      const pages: Page[] = [];
      if (timing === "while running") {
        await waitForFile(path.join(root, "written"), false);
        pages.push(...(await readPages(manager, processId, workspaceId, reader, "running")));
        await fsPromises.writeFile(path.join(root, "gate"), "");
      }
      await waitForFile(path.join(outputDir, "exit_code"), true);
      pages.push(...(await readPages(manager, processId, workspaceId, reader, "exited")));
      checkPages(pages, reader, expected);
      checkCuts(pages, expected);
    },
    bytes
  );
}

const bg = (pieces: number[], size: number, end: number, repeat: number, pad = 0): Segment => ({
  pieces,
  size,
  end,
  repeat,
  pad,
});
const pagesProperty = property(
  gen.array(segmentGen, { minLength: 1, maxLength: 4 }),
  timingGen,
  readerGen,
  judgePages
);

// The oracle's constructed outputs: more than a page, lines longer than a page and than the read
// window, a long line of é, blank lines, fences and backtick runs, no final line end, lines of
// exactly a page and one byte over, a character across the cut, and CR-only progress past the
// window while running (the page after the cut can be empty).
const PAGE_EXAMPLES: Array<[Segment[], Timing, Reader]> = [
  [[bg([P.word], 80, END.lf, 600)], "after exit", "task_await"],
  [[bg([P.cjk], 80, END.lf, 600)], "while running", "bash_output"],
  [[bg([], 40000, END.lf, 1)], "after exit", "task_await"],
  [[bg([P.word], 20001, END.lf, 1, 1)], "while running", "task_await"],
  [[bg([P.word], 70000, END.lf, 1)], "after exit", "bash_output"],
  [
    [bg([P.word], 0, END.lf, 1), bg([], 0, END.lf, 3), bg([P.word], 0, END.none, 1)],
    "after exit",
    "task_await",
  ],
  [
    [
      bg([P.fence], 0, END.lf, 1),
      bg([P.word, P.backtick, P.fence, P.space, P.space], 0, END.lf, 2),
      bg([P.space, P.fence], 0, END.crlf, 1),
    ],
    "after exit",
    "task_await",
  ],
  [
    [bg([P.word], 0, END.lf, 2), bg([P.word, P.space], 0, END.none, 1)],
    "while running",
    "bash_output",
  ],
  [
    [bg([], 16384, END.lf, 1), bg([], 0, END.lf, 2), bg([P.word], 0, END.lf, 1)],
    "while running",
    "task_await",
  ],
  [
    [
      bg([], 16383, END.lf, 1),
      bg([], 16384, END.lf, 1),
      bg([], 16385, END.lf, 1),
      bg([P.word], 0, END.lf, 1),
    ],
    "after exit",
    "task_await",
  ],
  [[bg([], 16384, END.lf, 1), bg([P.word], 0, END.lf, 2)], "while running", "bash_output"],
  [
    [
      bg([P.word, P.eAcute], 16385, END.lf, 1),
      bg([P.cjk], 16385, END.lf, 1),
      bg([P.emoji], 16385, END.lf, 1),
      bg([P.word], 0, END.lf, 1),
    ],
    "after exit",
    "task_await",
  ],
  [[bg([], 16383, END.cr, 4), bg([], 1, END.cr, 2)], "while running", "task_await"],
  [[bg([], 16384, END.lf, 1), bg([P.word], 0, END.none, 1)], "while running", "task_await"],
  [[bg([], 16385, END.lf, 1), bg([P.emoji], 16385, END.lf, 1)], "while running", "task_await"],
];

propTest(
  "background pages rebuild the output and cut only a line over a page",
  { seed: 1, maxRuns: 8, maxShrinkTrials: 20, timeout: 240_000 },
  PAGE_EXAMPLES.reduce((prop, example) => prop.example(example), pagesProperty)
);
