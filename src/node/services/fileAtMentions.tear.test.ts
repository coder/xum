// Property tests (tear pbt under bun test) for materializeFileAtMentions: the blocks a message's
// @mentions inject from a fixed workspace tree (text files, big files, binary files, a FIFO,
// directories, links in and out of the root) on the host-local runtime.
// Authority: fileAtMentions.ts JSDoc ("A mention that resolves to no readable file inside the
// workspace stays plain text", "A file over 1 MB without a range, and mentions past the cap, get a
// one-line note"; readMentionedFile: "Only a regular file is read"; fitMuxFileBlock: "Cutting to
// fit, rather than dropping the block, keeps the user's mention visible"); the feature plan of
// commit b9635075d (the <mux-file> block with the file's lines in a fenced block); decisions by
// Thomas Kosiewski, 2026-12-06: AM3 (cut a block to fit, the truncated note counted), AM4 (line
// cuts on whole characters), AM5 (notes where something is left out), AM8 (dedupe by resolved
// path and lines), AM10 (the fence's language by extension). The budgets are fileAtMentions.ts's:
// 10 mentions read, 64 KB a message, 32 KB a block, 500 lines, 4,096 bytes a line, 1 MB read whole.
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import type { ExecStream, Runtime } from "@/node/runtime/Runtime";
import { materializeFileAtMentions, type MaterializedFileMention } from "./fileAtMentions";

const SEED = 1;
const MAX_MENTIONS = 10;
const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_BLOCK_BYTES = 32 * 1024;
const MAX_LINES = 500;
const MAX_LINE_BYTES = 4096;
const MB = 1024 * 1024;
const MTIME_MS = Date.UTC(2020, 0, 2);
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

// ---------------------------------------------------------------------------------------------
// The tree, built once: what each name is, and a text file's content.
// ---------------------------------------------------------------------------------------------

const lines = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, i) => line(i));
const TEXT_FILES: Record<string, string> = {
  "a.ts": lines(6, (i) => `const a${i} = ${i};`).join("\n"),
  "src/b.tsx": lines(4, (i) => `<B n={${i}} />`).join("\r\n") + "\r\n",
  // Backtick runs the fence must outgrow, and a closing frame tag in content.
  "docs/c.md": ["# C", "```ts", "x ```` y", "</mux-file>", "end"].join("\n"),
  "src/@types/d.ts": "",
  "..notes.md": "one\ntwo\nthree\n",
  // A line past 4,096 bytes of three-byte characters, cut inside none; four-byte ones too.
  "é/ü.py": ["print('é')", "\u20AC".repeat(1500), "\u{1F600}".repeat(1100), "x\ty <b>&"].join("\n"),
  "lib/e.rs": lines(620, (i) => `fn f${i}() {}`).join("\n"),
  // 400 lines of 100 bytes: past the 32 KB block budget.
  "wide.md": lines(400, (i) => `${String(i).padStart(4, "0")}${"w".repeat(96)}`).join("\n"),
  "wide2.md": lines(400, (i) => `${String(i).padStart(4, "1")}${"v".repeat(96)}`).join("\n"),
  "wide3.md": lines(400, (i) => `${String(i).padStart(4, "2")}${"u".repeat(96)}`).join("\n"),
  // Exactly 32 KB of content: 331 lines of 98 bytes and their newlines.
  "exact32.md": lines(331, (i) => `${String(i).padStart(3, "0")}${"q".repeat(95)}`).join("\n"),
  "j.js": "let j;",
  "k.jsx": "<K />",
  "l.yml": "l: 1",
  "m.go": "package m",
  "s.css": "a {}",
  "i.html": "<p>i</p>",
  // Past 1 MB with multi-byte characters across the chunk edges, and with lines past 4,096 bytes.
  "bigutf.log": lines(60_000, (i) => `${i + 1} é€\u{1F600}${"é".repeat(i % 7)}`).join("\n"),
  "bigwide.log": lines(
    220,
    (i) => `${i + 1}${i % 2 ? "\u20AC".repeat(1700) : "w".repeat(5000)}`
  ).join("\n"),
  // After exact32.md's whole block, a block that fills the 64 KB message budget to the byte.
  "fill.md": (() => {
    const footer = "\n```\n</mux-file>";
    const used =
      bytes(`<mux-file path="exact32.md" range="L1-L331">\n\`\`\`md\n`) + 32 * 1024 + footer.length;
    const room = 64 * 1024 - used;
    // n lines (n - 1 of 99 characters and their newlines, then the rest), n with three digits.
    const content =
      room - footer.length - bytes(`<mux-file path="fill.md" range="L1-L100">\n\`\`\`md\n`);
    const n = Math.floor(content / 100) + 1;
    return [...lines(n - 1, () => "f".repeat(99)), "g".repeat(content - 100 * (n - 1))].join("\n");
  })(),
  "bin.dat": "head\nmid\u0000dle\ntail",
  "R&D.md": "r and d",
  'q"t.md': "quoted",
  "<x>.md": "angled",
  Makefile: "all:\n\ttrue",
  "x.YAML": "a: 1",
  "data.json": '{"a":1}',
  "run.sh": "echo hi",
  // Exactly 1 MB, the most read whole.
  "exact.txt": (() => {
    const body = lines(1000, (i) => `${String(i).padStart(1047, "e")}`).join("\n");
    return body + "\n" + "z".repeat(MB - bytes(body) - 1);
  })(),
  // Past 1 MB, so only a range reads it; one with NUL in its second line.
  "big.log": lines(30_000, (i) => `line ${i + 1} ${"b".repeat(30)}`).join("\n"),
  "bigbin.log": [
    "start",
    "bad\u0000line",
    ...lines(30_000, (i) => `line ${i + 3} ${"c".repeat(30)}`),
  ].join("\n"),
};
const DIRS = ["src", "docs", "src/@types", "é", "lib", "dir1"];
const FIFO = "pipe.fifo";
// Links: in to a file and to a directory, out to a file and a directory, to /dev/zero, dangling.
const LINKS: Record<string, string> = {
  "link1.md": "a.ts",
  linkin: "src",
  "link2.ts": "../outside/secret.txt",
  linkdir: "../outside",
  linkzero: "/dev/zero",
  dangling: "missing-target.md",
};
type Kind = { kind: "text"; name: string } | { kind: "none" };
/** What a path under the root is once links are followed: a text file (by its name) or nothing. */
const TARGETS: ReadonlyArray<readonly [string, Kind]> = [
  ...Object.keys(TEXT_FILES).map((name): [string, Kind] => [name, { kind: "text", name }]),
  ["link1.md", { kind: "text", name: "a.ts" }],
  ["linkin/b.tsx", { kind: "text", name: "src/b.tsx" }],
  ...[
    FIFO,
    ...DIRS,
    "link2.ts",
    "linkdir",
    "linkdir/secret.txt",
    "linkzero",
    "dangling",
    "missing.ts",
    "a.ts/x",
  ].map((name): [string, Kind] => [name, { kind: "none" }]),
];
// Paths whose spelling leaves the root, or names no entry: each injects nothing. On the local
// runtime a backslash is part of a name, so `src\\b.tsx` names no file (on SSH it would).
const ESCAPES = [
  "src\\b.tsx",
  "../outside/secret.txt",
  "src/../../outside/secret.txt",
  "/etc/hostname",
  "../outside/back/a.ts",
  "~/x.txt",
  "./",
  "here",
];
// How a mention spells a path under the root.
const SPELLINGS: ReadonlyArray<(p: string) => string> = [
  (p) => p,
  (p) => `./${p}`,
  (p) => (p.includes("/") ? p.replace("/", "//") : `.//${p}`),
  (p) => `x/../${p}`,
  (p) => `../ws/${p}`,
];

let base = "";
let root = "";
beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "at-mentions-tear-")));
  root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.txt"), "SECRET-OUTSIDE\n");
  await fs.symlink("../ws", path.join(outside, "back"));
  for (const dir of DIRS) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const [name, content] of Object.entries(TEXT_FILES)) {
    await fs.writeFile(path.join(root, name), content);
    await fs.utimes(path.join(root, name), MTIME_MS / 1000, MTIME_MS / 1000);
  }
  for (const [name, target] of Object.entries(LINKS))
    await fs.symlink(target, path.join(root, name));
  // A FIFO with no writer: opening it to read would wait forever.
  spawnSync("mkfifo", [path.join(root, FIFO)]);
});
afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The runtime: the host-local one, recording what it stats and reads, how each read ends, and
// how many commands production runs.
// ---------------------------------------------------------------------------------------------

interface Log {
  io: string[];
  reads: Array<{ target: string; state: "open" | "ended" | "failed" | "cancelled" }>;
  spawned: number;
}
const closed = (): ReadableStream<Uint8Array> => new ReadableStream({ start: (c) => c.close() });
function recordingRuntime(log: Log): Runtime {
  const local = createRuntime({ type: "local" }, { projectPath: root });
  const runtime = Object.create(local) as Runtime;
  Object.assign(runtime, {
    exec: (): Promise<ExecStream> => {
      log.spawned += 1;
      return Promise.resolve({
        stdout: closed(),
        stderr: closed(),
        stdin: new WritableStream<Uint8Array>(),
        exitCode: Promise.resolve(127),
        duration: Promise.resolve(0),
      });
    },
    stat: (target: string, signal?: AbortSignal) => {
      log.io.push(target);
      return local.stat(target, signal);
    },
    readFile: (
      target: string,
      signal?: AbortSignal,
      options?: Parameters<Runtime["readFile"]>[2]
    ) => {
      log.io.push(target);
      const read: Log["reads"][number] = { target, state: "open" };
      log.reads.push(read);
      const reader = local.readFile(target, signal, options).getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              read.state = "ended";
              controller.close();
            } else controller.enqueue(next.value);
          } catch (error) {
            read.state = "failed";
            controller.error(error);
          }
        },
        cancel: (reason) => {
          read.state = "cancelled";
          return reader.cancel(reason);
        },
      });
    },
  });
  return runtime;
}

/** The call, or "deadline" when it has not settled in time (a FIFO read parks it), then the FIFO released. */
async function materialize(
  text: string,
  runtime: Runtime
): Promise<MaterializedFileMention[] | "deadline"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), 5000);
  });
  const call = materializeFileAtMentions(text, { runtime, workspacePath: root });
  try {
    const outcome = await Promise.race([call, deadline]);
    if (outcome === "deadline") {
      // A writer that closes at once ends the parked read, so the process can exit.
      const writer = await fs
        .open(path.join(root, FIFO), fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)
        .catch(() => null);
      await writer?.close();
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// Mentions and what each one owes.
// ---------------------------------------------------------------------------------------------

type Lines = { startLine: number; endLine: number } | "none" | "bad";
interface Mention {
  token: string;
  spelled: string;
  target: Kind | "outside";
  lines: Lines;
}
const FRAGMENTS: ReadonlyArray<(s: number, e: number) => [string, Lines]> = [
  () => ["", "none"],
  () => ["", "none"],
  (s, e) => [`#L${s}-${e}`, { startLine: s, endLine: e }],
  (s) => [`#l${s}`, { startLine: s, endLine: s }],
  (s, e) => [`#L${s}-L${e}`, { startLine: s, endLine: e }],
  (s, e) => [`#L${e + 1}-${s}`, "bad"],
  () => ["#L0", "bad"],
  () => ["#anchor", "bad"],
];
const mentionGen = gen
  .tuple(
    gen.frequency<number>([
      [6, gen.int(0, TARGETS.length - 1)],
      [1, gen.int(-ESCAPES.length, -1)],
    ]),
    gen.frequency<number>([
      [5, gen.constant(0)],
      [1, gen.int(0, SPELLINGS.length - 1)],
    ]),
    gen.int(0, FRAGMENTS.length - 1),
    gen.frequency<number>([
      [4, gen.int(1, 8)],
      [1, gen.int(1, 30_000)],
    ]),
    gen.frequency<number>([
      [4, gen.int(0, 8)],
      [1, gen.int(0, 700)],
    ])
  )
  .map(([which, spelling, fragment, start, span]): Mention => {
    const [name, target] = which < 0 ? [ESCAPES[-which - 1], "outside" as const] : TARGETS[which];
    const spelled = which < 0 ? name : SPELLINGS[spelling](name);
    const [suffix, range] = FRAGMENTS[fragment](start, start + span);
    return { token: spelled + suffix, spelled, target, lines: range };
  });
// Ranges in the files over 1 MB, anywhere from the first line to just past the last: those
// stream just their lines, over chunk edges, to the range's end or the file's.
const BIG_FILES = ["big.log", "bigbin.log", "bigutf.log", "bigwide.log"];
const bigRangeGen = gen
  .tuple(gen.constantFrom(...BIG_FILES), gen.int(0, 1000), gen.int(0, 600))
  .map(([name, at, span]): Mention => {
    const count = fileLines(TEXT_FILES[name]).length;
    const start = 1 + Math.floor((at / 1000) * (count + 3));
    return {
      token: `${name}#L${start}-${start + span}`,
      spelled: name,
      target: { kind: "text", name },
      lines: { startLine: start, endLine: start + span },
    };
  });
const anyMentionGen = gen.frequency<Mention>([
  [5, mentionGen],
  [1, bigRangeGen],
]);

/** The line of `name` that holds byte `offset`. */
const lineAtByte = (name: string, offset: number) =>
  Buffer.from(TEXT_FILES[name]).subarray(0, offset).toString("latin1").split("\n").length;

/** A mention of a tree entry or a spelled path as written, with any range it names. */
function plainMention(token: string): Mention {
  const [spelled, fragment] = token.split("#");
  const name = path.posix.normalize(spelled);
  const target = TARGETS.find(([entry]) => entry === name)?.[1] ?? ("outside" as const);
  const range = fragment === undefined ? "none" : /^L(\d+)-(\d+)$/.exec(fragment);
  return {
    token,
    spelled,
    target,
    lines:
      range === "none"
        ? "none"
        : range === null
          ? "bad"
          : { startLine: Number(range[1]), endLine: Number(range[2]) },
  };
}

const fileLines = (content: string) =>
  content === "" ? [] : content.split("\n").map((line) => line.replace(/\r$/, ""));
/** A line within 4,096 bytes stays; a longer one keeps its longest prefix of whole characters within them. */
function cutLine(line: string): string {
  let kept = "";
  for (const character of line) {
    if (bytes(kept + character) > MAX_LINE_BYTES) break;
    kept += character;
  }
  return kept;
}
const LANGUAGES: Record<string, string> = {
  ...{
    ".ts": "ts",
    ".tsx": "tsx",
    ".js": "js",
    ".jsx": "jsx",
    ".json": "json",
    ".md": "md",
    ".yml": "yaml",
  },
  ...{
    ".yaml": "yaml",
    ".sh": "sh",
    ".py": "py",
    ".go": "go",
    ".rs": "rs",
    ".css": "css",
    ".html": "html",
  },
};
const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const BLOCK_RE =
  /^<mux-file path="([^"]*)" range="(empty|L(\d+)-L(\d+))"( truncated="true")?>\n(`{3,})([a-z]*)\n([\s\S]*)\n\6\n<\/mux-file>$/;

/** The block the plan shows for `shown` lines of `display` from line `start`. */
function formatBlock(
  display: string,
  start: number,
  shown: readonly string[],
  truncated: boolean,
  fence: string
) {
  const label = shown.length === 0 ? "empty" : `L${start}-L${start + shown.length - 1}`;
  const note = truncated ? ' truncated="true"' : "";
  const language = LANGUAGES[path.extname(display).toLowerCase()] ?? "";
  return `<mux-file path="${escapeAttribute(display)}" range="${label}"${note}>\n${fence}${language}\n${shown.join("\n")}\n${fence}\n</mux-file>`;
}
/** The fence: longer than every backtick run in the lines, at least three. */
const fenceFor = (cut: readonly string[]) =>
  "`".repeat(
    Math.max(
      3,
      1 + Math.max(0, ...cut.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length)))
    )
  );
/** Whether the first `count` cut lines, as a block, would pass a budget: 500 lines, 32 KB, the room. */
function overBudget(
  display: string,
  requested: readonly string[],
  start: number,
  count: number,
  room: number
) {
  const cut = requested.slice(0, MAX_LINES).map(cutLine);
  const shown = cut.slice(0, count);
  const truncated =
    requested.length > count || shown.some((line, index) => line !== requested[index]);
  return (
    count > MAX_LINES ||
    bytes(shown.join("\n")) > MAX_BLOCK_BYTES ||
    bytes(formatBlock(display, start, shown, truncated, fenceFor(cut))) > room
  );
}

/** Checks one content block against the lines it was asked for, with `room` bytes left. */
function expectBlock(
  result: MaterializedFileMention,
  mention: Mention,
  requested: readonly string[],
  start: number,
  room: number,
  at: string
) {
  const match = BLOCK_RE.exec(result.block);
  expect(match !== null, `block-frame${at}`).toBe(true);
  if (match === null) return;
  const [, attr, label, first, last, truncatedAttr, fence, language, body] = match;
  expect(attr, `block-path-escaped${at}`).toBe(escapeAttribute(mention.spelled));
  const ext = path.extname(mention.spelled).toLowerCase();
  expect(language, `block-language${at}`).toBe(LANGUAGES[ext] ?? "");
  const shown = label === "empty" ? [] : body.split("\n");
  const cut = requested.slice(0, MAX_LINES).map(cutLine);
  // The fence outgrows every backtick run in the lines.
  const longestRun = Math.max(
    0,
    ...cut.flatMap((line) => (line.match(/`+/g) ?? []).map((run) => run.length))
  );
  expect(fence.length, `block-fence${at}`).toBe(Math.max(3, longestRun + 1));
  expect(shown, `block-shows-the-file's-lines${at}`).toEqual(cut.slice(0, shown.length));
  if (label !== "empty") {
    expect([Number(first), Number(last)], `block-label${at}`).toEqual([
      start,
      start + shown.length - 1,
    ]);
  } else expect(requested.length, `empty-only-for-no-lines${at}`).toBe(0);
  const truncated =
    requested.length > shown.length || shown.some((line, index) => line !== requested[index]);
  expect(truncatedAttr !== undefined, `block-truncated-note${at}`).toBe(truncated);
  const contentBytes = bytes(shown.join("\n"));
  expect(contentBytes <= MAX_BLOCK_BYTES, `block-within-32KB${at}`).toBe(true);
  expect(bytes(result.block) <= room, `block-within-room${at}`).toBe(true);
  expect(result.block, `block-format${at}`).toBe(
    formatBlock(mention.spelled, start, shown, truncated, fenceFor(cut))
  );
  // Cut to fit: one more line would pass the 500 lines, the 32 KB or the room left.
  if (shown.length < cut.length) {
    expect(
      overBudget(mention.spelled, requested, start, shown.length + 1, room),
      `block-cut-only-to-fit${at}`
    ).toBe(true);
  }
}

propTest(
  "each mention injects its file's own lines from inside the workspace, within the budgets",
  { seed: SEED, maxRuns: 25, timeout: 60_000 },
  property(
    gen.array(anyMentionGen, { minLength: 1, maxLength: 13 }),
    gen.constantFrom(" ", ".", ",", ")"),
    async (mentions, right, cx) => {
      const text = `see ${mentions.map((m) => `${right === ")" ? "(" : ""}@${m.token}${right}`).join(" ")}`;
      const log: Log = { io: [], reads: [], spawned: 0 };
      const runtime = recordingRuntime(log);
      const results = await materialize(text, runtime);
      expect(results, "every-call-finishes").not.toBe("deadline");
      if (results === "deadline") return;
      // Every read has ended, failed or been cancelled when the call settles.
      expect(
        log.reads.filter((read) => read.state === "open").map((read) => read.target),
        "every-read-closed"
      ).toEqual([]);
      expect(log.spawned, "host-local-runs-no-command").toBe(0);
      const realRoot = await fs.realpath(root);
      for (const target of log.io) {
        const real = await fs.realpath(target).catch(() => target);
        expect(real.startsWith(realRoot + path.sep), `reads-stay-inside:${target}`).toBe(true);
      }
      // Walk the mentions as the rules state them, consuming the results in order.
      const seen = new Set<string>();
      let attempted = 0;
      let pastCap = 0;
      let used = 0;
      let index = 0;
      for (const mention of mentions) {
        const lexical = path.resolve(root, mention.spelled);
        const inside = lexical.startsWith(root + path.sep);
        const lineKey =
          typeof mention.lines === "object"
            ? `${mention.lines.startLine}-${mention.lines.endLine}`
            : "";
        const key =
          mention.lines !== "bad" && inside ? `${lexical}#${lineKey}` : `token:${mention.token}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (attempted === MAX_MENTIONS) {
          pastCap += 1;
          continue;
        }
        attempted += 1;
        if (
          mention.lines === "bad" ||
          mention.target === "outside" ||
          mention.target.kind === "none"
        )
          continue;
        const content = TEXT_FILES[mention.target.name];
        const result = results[index] as MaterializedFileMention | undefined;
        const at = `:${mention.token}`;
        const big = bytes(content) > MB;
        if (big && mention.lines === "none") {
          const note = `<mux-file path="${escapeAttribute(mention.spelled)}" omitted="larger than 1 MB; mention a line range" />`;
          if (bytes(note) > MAX_TOTAL_BYTES - used) continue;
          expect(result?.block, `big-file-note${at}`).toBe(note);
          expect(result?.content, `big-file-no-state${at}`).toBeUndefined();
          expect(
            [result?.token, result?.resolvedPath],
            `big-file-note-names-the-mention${at}`
          ).toEqual([mention.token, lexical]);
          used += bytes(note);
          index += 1;
          continue;
        }
        const all = fileLines(content);
        const startLine = mention.lines === "none" ? 1 : mention.lines.startLine;
        const endLine = mention.lines === "none" ? all.length : mention.lines.endLine;
        if (all.length > 0 && startLine > all.length) continue;
        const requested = all.slice(startLine - 1, endLine);
        // A NUL byte marks a binary file: read whole it holds one anywhere; a range of a file over
        // 1 MB holds one in the lines read for it.
        if ((big ? requested.slice(0, MAX_LINES + 1).join("\n") : content).includes("\u0000"))
          continue;
        const room = MAX_TOTAL_BYTES - used;
        // A block whose frame and first line do not fit is left out for space.
        if (result === undefined || result.token !== mention.token) {
          expect(
            overBudget(mention.spelled, requested, startLine, Math.min(1, requested.length), room),
            `left-out-only-for-space${at}`
          ).toBe(true);
          continue;
        }
        cx.collect(big ? "range of a big file" : mention.lines === "none" ? "whole file" : "range");
        expectBlock(result, mention, requested, startLine, room, at);
        expect(result.resolvedPath, `resolved-path${at}`).toBe(lexical);
        // A file read whole hands the tracker that read's content and modification time.
        expect(result.content, `recorded-content${at}`).toBe(big ? undefined : content);
        expect(result.modifiedTimeMs, `recorded-mtime${at}`).toBe(big ? undefined : MTIME_MS);
        used += bytes(result.block);
        index += 1;
      }
      if (
        pastCap > 0 &&
        bytes(`<mux-file omitted="${pastCap} more @mentions; at most 10 are read" />`) <=
          MAX_TOTAL_BYTES - used
      ) {
        expect(results[index], "cap-note").toEqual({
          token: "",
          resolvedPath: "",
          block: `<mux-file omitted="${pastCap} more @mentions; at most ${MAX_MENTIONS} are read" />`,
        });
        index += 1;
      }
      expect(results.length, "no-other-results").toBe(index);
      expect(
        results.reduce((sum, r) => sum + bytes(r.block), 0) <= MAX_TOTAL_BYTES,
        "within-64KB"
      ).toBe(true);
      // The same input gives the same answer.
      expect(
        await materialize(text, recordingRuntime({ io: [], reads: [], spawned: 0 })),
        "same-answer-twice"
      ).toEqual(results);
    }
  )
    // Three blocks of 32 KB: the third is cut to the room the 64 KB message budget leaves, and
    // the blocks after it are left out for space.
    .example([
      ["wide.md", "wide2.md", "wide3.md", "a.ts", "lib/e.rs"].map((name) => plainMention(name)),
      " ",
    ])
    // A block of exactly 32 KB, then blocks that fill the room left to the byte.
    .example([
      ["exact32.md", "wide.md", "wide2.md", "exact32.md#L1-331"].map((name) => plainMention(name)),
      " ",
    ])
    .example([["exact32.md", "fill.md", "a.ts"].map((name) => plainMention(name)), " "])
    // What injects nothing: a FIFO with no writer, directories, links out of the root, to
    // /dev/zero and dangling, a binary file, a missing file.
    .example([
      [
        FIFO,
        "dir1",
        "src",
        "link2.ts",
        "linkdir/secret.txt",
        "linkzero",
        "dangling",
        "bin.dat",
        "missing.ts",
        "link1.md",
      ].map((name) => plainMention(name)),
      " ",
    ])
    // The other fence languages, and none for an extension the table lacks.
    .example([
      [
        "data.json",
        "run.sh",
        "é/ü.py",
        "lib/e.rs",
        "src/b.tsx",
        "a.ts",
        "docs/c.md",
        "Makefile",
        "x.YAML",
        "..notes.md",
      ].map((name) => plainMention(name)),
      " ",
    ])
    // Ranges over the read's 64 KB chunk edges in a file over 1 MB with multi-byte characters,
    // and a file of exactly 1 MB, which is read whole.
    .example([
      [
        ...[1, 2, 3, 5, 8].map(
          (k) =>
            `bigutf.log#L${lineAtByte("bigutf.log", k * 65536) - 2}-${lineAtByte("bigutf.log", k * 65536) + 2}`
        ),
        "exact.txt",
      ].map((name) => plainMention(name)),
      " ",
    ])
    // Every fence language, and ranges at the end of each file over 1 MB and past it.
    .example([
      ["j.js", "k.jsx", "l.yml", "m.go", "s.css", "i.html", "x.YAML"].map((name) =>
        plainMention(name)
      ),
      " ",
    ])
    .example([
      [
        "big.log#L30000-30001",
        "bigwide.log#L220-221",
        "big.log#L29990-30010",
        "bigutf.log#L59999-60100",
        "bigwide.log#L218-230",
        "bigwide.log#L221-225",
        "big.log#L30001-30002",
        "bigutf.log#L1-600",
      ].map((name) => plainMention(name)),
      " ",
    ])
    // Past the cap of ten, with repeats under other spellings that count once.
    .example([
      [
        ...["a.ts", "./a.ts", "x/../a.ts", "a.ts#L1-2"],
        ...Object.keys(TEXT_FILES).slice(1, 11),
      ].map((name) => plainMention(name)),
      ",",
    ])
);
