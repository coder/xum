import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { trackWrites, whenWritten, type TrackedStream } from "./processExit";

// A CLI that writes megabytes to a piped stdout and exits: every byte must reach a reader that
// starts late (a slow tee, a busy exec channel). Bun reports no backpressure on such a pipe, so
// an exit that trusted writableNeedDrain kept only the pipe's first 64 KB.
describe("exitAfterStdoutFlush", () => {
  test("a late reader of a piped stdout gets every line, the last one included", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "process-exit-"));
    const script = path.join(dir, "writer.ts");
    await fs.writeFile(
      script,
      [
        `import { exitAfterStdoutFlush, trackStdioWrites } from ${JSON.stringify(path.join(import.meta.dir, "processExit.ts"))};`,
        "trackStdioWrites();",
        'const data = "x".repeat(1_000_000);',
        "for (let i = 0; i < 8; i++) process.stdout.write(`${JSON.stringify({ i, data })}\\n`);",
        'process.stdout.write(`${JSON.stringify({ type: "run-complete" })}\\n`);',
        "exitAfterStdoutFlush(0, 30_000);",
      ].join("\n")
    );
    try {
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
      await Bun.sleep(500);
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      const lines = out.trimEnd().split("\n");
      expect(lines).toHaveLength(9);
      expect(JSON.parse(lines[8])).toEqual({ type: "run-complete" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

// `xum run --json | head -1`: head exits after one line and the CLI's next write fails with EPIPE.
// Node (the shipped CLI's runtime) raised it as an uncaught exception: a stack trace and exit 1.
describe("trackStdioWrites", () => {
  test("a stdout whose reader closed ends the process quietly with the SIGPIPE status", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "process-exit-"));
    const script = path.join(dir, "writer.mts");
    const stderrPath = path.join(dir, "stderr.txt");
    await fs.writeFile(
      script,
      [
        `import { trackStdioWrites } from ${JSON.stringify(path.join(import.meta.dir, "processExit.ts"))};`,
        "trackStdioWrites();",
        'setInterval(() => process.stdout.write("line\\n"), 1);',
      ].join("\n")
    );
    try {
      const pipeline = Bun.spawn(
        [
          "bash",
          "-c",
          'node --no-warnings "$1" 2>"$2" | head -n 1 >/dev/null; echo "${PIPESTATUS[0]}"',
          "bash",
          script,
          stderrPath,
        ],
        { stdout: "pipe", stderr: "inherit" }
      );
      const status = (await new Response(pipeline.stdout).text()).trim();
      await pipeline.exited;
      expect({ status, stderr: await fs.readFile(stderrPath, "utf8") }).toEqual({
        status: "141",
        stderr: "",
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

// A stream whose write callbacks run only when the test releases them, like a pipe nobody reads.
class HeldStream extends EventEmitter {
  readonly calls: Array<{ chunk: unknown; encoding: unknown; release: (error?: Error) => void }> =
    [];
  write(chunk: unknown, encoding?: unknown, callback?: (error?: Error | null) => void): boolean {
    this.calls.push({ chunk, encoding, release: (error) => callback?.(error) });
    return false;
  }
}

/** True when the promise settles within a short wait; a tracker that never idles stays false. */
async function settlesSoon(promise: Promise<void>): Promise<boolean> {
  return Promise.race([promise.then(() => true), Bun.sleep(50).then(() => false)]);
}

describe("trackWrites", () => {
  test("whenWritten waits for every write's callback and forwards each caller's callback", async () => {
    const stream = new HeldStream();
    trackWrites(stream as unknown as TrackedStream);
    const seen: string[] = [];
    stream.write("a", (error?: Error | null) => seen.push(`a:${error?.message ?? "ok"}`));
    stream.write("b", "latin1", (error?: Error | null) => seen.push(`b:${error?.message ?? "ok"}`));
    stream.write("c");
    expect(stream.calls.map((call) => [call.chunk, call.encoding])).toEqual([
      ["a", undefined],
      ["b", "latin1"],
      ["c", undefined],
    ]);

    const written = whenWritten(stream as unknown as TrackedStream);
    stream.calls[0].release();
    stream.calls[1].release(new Error("EPIPE"));
    expect(await settlesSoon(written)).toBe(false);
    stream.calls[2].release();
    expect(await settlesSoon(written)).toBe(true);
    expect(seen).toEqual(["a:ok", "b:EPIPE"]);
  });

  test("a write that throws synchronously does not hold the exit", async () => {
    const stream = new HeldStream();
    stream.write = () => {
      throw new TypeError("invalid chunk");
    };
    trackWrites(stream as unknown as TrackedStream);
    expect(() => stream.write(123)).toThrow("invalid chunk");
    expect(await settlesSoon(whenWritten(stream as unknown as TrackedStream))).toBe(true);
  });

  test("whenWritten gives up on a stream that closes or errors with writes pending", async () => {
    for (const event of ["close", "error"]) {
      const stream = new HeldStream();
      trackWrites(stream as unknown as TrackedStream);
      stream.write("held");
      const written = whenWritten(stream as unknown as TrackedStream);
      expect(await settlesSoon(written)).toBe(false);
      stream.emit(event, new Error("gone"));
      expect(await settlesSoon(written)).toBe(true);
    }
  });

  test("whenWritten resolves at once for a stream nobody tracks", async () => {
    expect(await settlesSoon(whenWritten(new HeldStream() as unknown as TrackedStream))).toBe(true);
  });
});
