import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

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
