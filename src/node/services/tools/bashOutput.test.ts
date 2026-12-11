import { describe, expect, it } from "bun:test";
import { execFileSync } from "child_process";
import * as fs from "fs/promises";
import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import * as path from "path";
import { BASH_MAX_LINE_BYTES, BASH_MAX_TOTAL_BYTES } from "@/common/constants/toolLimits";
import { BashOutputRecord, bashOutputDir, saveBashOutputLog } from "./bashOutput";
import { TestTempDir } from "./testHelpers";

// Lines as the reader hands them over: their bytes, one Latin-1 character per byte.
const asBytes = (text: string) => Buffer.from(text, "utf8").toString("latin1");
const numbered = (count: number, width = 60) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1} `.padEnd(width, "x"));

function record(lines: readonly string[]): BashOutputRecord {
  const output = new BashOutputRecord();
  for (const line of lines) output.push(line);
  return output;
}
const capBashOutput = (lines: readonly string[]) => record(lines).cap();

const MARKER = /^\[(?:lines (\d+)-(\d+)|line (\d+)) of (\d+) omitted \(([^)]+)\)(?:: (.*))?\]$/;

function parseMarker(shown: string[]) {
  const index = shown.findIndex((line) => MARKER.test(line));
  const match = MARKER.exec(shown[index]);
  if (match == null) throw new Error(`No omission marker in ${shown.join("\n")}`);
  const first = Number(match[1] ?? match[3]);
  const last = Number(match[2] ?? match[3]);
  return { index, first, last, total: Number(match[4]), size: match[5], follow: match[6] };
}

describe("capBashOutput", () => {
  it("shows an output within the cap whole", () => {
    const lines = numbered(100);

    const capped = capBashOutput(lines);

    expect(capped.cut).toBe(false);
    expect(capped.render(undefined)).toBe(lines.join("\n"));
  });

  it("shows the head and tail of a long output at whole lines, with the omitted range between", () => {
    const lines = numbered(2000);

    const capped = capBashOutput(lines);
    const shown = capped.render("/logs/call.log").split("\n");
    const marker = parseMarker(shown);

    expect(capped.cut).toBe(true);
    // Head and tail are whole lines of the output, and the marker covers exactly the rest.
    expect(shown.slice(0, marker.index)).toEqual(lines.slice(0, marker.first - 1));
    expect(shown.slice(marker.index + 1)).toEqual(lines.slice(marker.last));
    expect(marker.total).toBe(2000);
    // Each half holds at most half the cap.
    for (const half of [shown.slice(0, marker.index), shown.slice(marker.index + 1)]) {
      const bytes = half.reduce(
        (sum: number, line: string) => sum + Buffer.byteLength(line) + 1,
        0
      );
      expect(bytes).toBeLessThanOrEqual(BASH_MAX_TOTAL_BYTES / 2);
      expect(bytes).toBeGreaterThan(BASH_MAX_TOTAL_BYTES / 2 - 64);
    }
    expect(marker.follow).toBe(`sed -n '${marker.first},${marker.last}p' '/logs/call.log'`);
  });

  it("shows the last lines of an output far longer than the tail", () => {
    const lines = numbered(50_000);

    const shown = capBashOutput(lines).render(undefined).split("\n");
    const marker = parseMarker(shown);

    expect(shown.slice(marker.index + 1)).toEqual(lines.slice(marker.last));
    expect(marker.last + shown.length - marker.index - 1).toBe(50_000);
  });

  it("counts and saves an output of a million empty lines", () => {
    const lines = [...Array.from({ length: 1_000_000 }, () => ""), "last"];
    const output = record(lines);

    const shown = output.cap().render(undefined).split("\n");
    const marker = parseMarker(shown);

    expect(marker.total).toBe(1_000_001);
    expect(shown.at(-1)).toBe("last");
    expect(output.logText().join("")).toBe(`${"\n".repeat(1_000_000)}last\n`);
  });

  it("names a single omitted line, and no command without a log", () => {
    // Just over the cap: two halves of whole lines leave one line out.
    const lines = numbered(Math.floor(BASH_MAX_TOTAL_BYTES / 64) + 1, 63);

    const shown = capBashOutput(lines).render(undefined).split("\n");
    const marker = parseMarker(shown);

    expect(marker.first).toBe(marker.last);
    expect(shown[marker.index]).toBe(`[line ${marker.first} of ${lines.length} omitted (64B)]`);
  });

  it("clips a long line with a marker and shows the lines after it", () => {
    const long = asBytes("é".repeat(BASH_MAX_LINE_BYTES));
    const lines = ["before", long, "after"];

    const capped = capBashOutput(lines);
    const shown = capped.render(undefined).split("\n");

    expect(capped.cut).toBe(true);
    expect(shown[0]).toBe("before");
    expect(shown[2]).toBe("after");
    // Clipped at a character boundary: whole characters, then the marker.
    expect(shown[1]).toBe(`${"é".repeat(BASH_MAX_LINE_BYTES / 2)}[… 1.0KB clipped]`);
  });

  it("shows control bytes and invalid UTF-8 as escapes", () => {
    const shown = capBashOutput(["\x1b[31mred\x1b[0m \x07 \xff"]).render(undefined);

    expect(shown).toBe("red \\x07 \\xff");
  });
});

describe("saveBashOutputLog", () => {
  it("saves the bytes of every line, each ended by LF, readable by the marker's command", async () => {
    using tempDir = new TestTempDir("bash-output-log");
    const lines = [...numbered(2000), asBytes("ünïcode"), "\xff"];
    const dir = bashOutputDir(tempDir.path);

    const logPath = await saveBashOutputLog(
      nodeHostFiles,
      dir,
      "toolu_01",
      record(lines).logText()
    );
    const marker = parseMarker(capBashOutput(lines).render(logPath).split("\n"));

    expect(logPath).toBe(path.join(tempDir.path, "host", "bash-output", "toolu_01.log"));
    expect(await fs.readFile(logPath)).toEqual(
      Buffer.from(lines.map((line) => `${line}\n`).join(""), "latin1")
    );
    expect((await fs.stat(logPath)).mode & 0o777).toBe(0o600);
    const printed = execFileSync("sh", ["-c", marker.follow], { encoding: "latin1" });
    expect(printed).toBe(
      lines
        .slice(marker.first - 1, marker.last)
        .map((line) => `${line}\n`)
        .join("")
    );
  });

  it("keeps an existing log and saves a call run again under a numbered name", async () => {
    using tempDir = new TestTempDir("bash-output-log-taken");
    const dir = bashOutputDir(tempDir.path);

    const first = await saveBashOutputLog(nodeHostFiles, dir, "call", ["one\n"]);
    const second = await saveBashOutputLog(nodeHostFiles, dir, "call", ["two\n"]);

    expect(path.basename(second)).toBe("call-2.log");
    expect(await fs.readFile(first, "utf8")).toBe("one\n");
    expect(await fs.readFile(second, "utf8")).toBe("two\n");
  });

  it("keeps a call ID's path characters out of the file name", async () => {
    using tempDir = new TestTempDir("bash-output-log-name");
    const dir = bashOutputDir(tempDir.path);

    const logPath = await saveBashOutputLog(nodeHostFiles, dir, "../../escape", ["x\n"]);

    expect(path.dirname(logPath)).toBe(dir);
  });

  it("refuses a link in place of its folder", async () => {
    using tempDir = new TestTempDir("bash-output-log-link");
    const elsewhere = path.join(tempDir.path, "elsewhere");
    await fs.mkdir(path.join(elsewhere, "bash-output"), { recursive: true });
    const sessionDir = path.join(tempDir.path, "session");
    await fs.mkdir(sessionDir);
    await fs.symlink(elsewhere, path.join(sessionDir, "host"));

    let error: unknown;
    try {
      await saveBashOutputLog(nodeHostFiles, bashOutputDir(sessionDir), "call", ["secret\n"]);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(await fs.readdir(path.join(elsewhere, "bash-output"))).toEqual([]);
  });

  it("refuses a link in place of the log file", async () => {
    using tempDir = new TestTempDir("bash-output-log-file-link");
    const dir = bashOutputDir(tempDir.path);
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(tempDir.path, "target");
    await fs.writeFile(target, "kept");
    // Every free name is a link: the save must not write through one.
    await fs.symlink(target, path.join(dir, "call.log"));

    const logPath = await saveBashOutputLog(nodeHostFiles, dir, "call", ["new\n"]);

    expect(await fs.readFile(target, "utf8")).toBe("kept");
    expect((await fs.lstat(logPath)).isFile()).toBe(true);
  });
});
