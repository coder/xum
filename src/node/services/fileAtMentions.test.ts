import { describe, expect, it } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { createRuntime } from "@/node/runtime/runtimeFactory";

import { materializeFileAtMentions } from "./fileAtMentions";

describe("materializeFileAtMentions", () => {
  it("materializes @file mentions into snapshot blocks", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-materialize-"));

    try {
      await fsPromises.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fsPromises.writeFile(
        path.join(tmpDir, "src", "foo.ts"),
        ["line1", "line2", "line3"].join("\n"),
        "utf8"
      );

      const runtime = createRuntime({ type: "local" }, { projectPath: tmpDir });

      const result = await materializeFileAtMentions("Please check @src/foo.ts", {
        runtime,
        workspacePath: tmpDir,
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.token).toBe("src/foo.ts");
      expect(result[0]?.resolvedPath).toBe(path.join(tmpDir, "src", "foo.ts"));
      expect(result[0]?.block).toContain('<mux-file path="src/foo.ts"');
      expect(result[0]?.block).toContain("line1");
      expect(result[0]?.block).toContain("line2");
      expect(result[0]?.content).toBe("line1\nline2\nline3");
      expect(typeof result[0]?.modifiedTimeMs).toBe("number");
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("materializes line range mentions", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-materialize-"));

    try {
      await fsPromises.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fsPromises.writeFile(
        path.join(tmpDir, "src", "foo.ts"),
        ["line1", "line2", "line3", "line4"].join("\n"),
        "utf8"
      );

      const runtime = createRuntime({ type: "local" }, { projectPath: tmpDir });

      const result = await materializeFileAtMentions("Check @src/foo.ts#L2-3", {
        runtime,
        workspacePath: tmpDir,
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.token).toBe("src/foo.ts#L2-3");
      expect(result[0]?.block).toContain('range="L2-L3"');
      expect(result[0]?.block).toContain("line2");
      expect(result[0]?.block).toContain("line3");
      expect(result[0]?.block).not.toContain("line1");
      expect(result[0]?.block).not.toContain("line4");
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns empty array when no @file mentions found", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-materialize-"));

    try {
      const runtime = createRuntime({ type: "local" }, { projectPath: tmpDir });

      const result = await materializeFileAtMentions("No file mentions here", {
        runtime,
        workspacePath: tmpDir,
      });

      expect(result).toHaveLength(0);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  /** Runs `check` on a fresh workspace (`ws`) with a sibling folder outside it (`outside`). */
  async function inWorkspace(
    check: (dirs: { ws: string; outside: string }) => Promise<void>
  ): Promise<void> {
    const tmpDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-materialize-"))
    );
    const ws = path.join(tmpDir, "ws");
    const outside = path.join(tmpDir, "outside");
    await fsPromises.mkdir(ws);
    await fsPromises.mkdir(outside);
    try {
      await check({ ws, outside });
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  }
  const materialize = (text: string, ws: string) =>
    materializeFileAtMentions(text, {
      runtime: createRuntime({ type: "local" }, { projectPath: ws }),
      workspacePath: ws,
    });

  it("injects nothing for a link that points out of the workspace", async () => {
    await inWorkspace(async ({ ws, outside }) => {
      await fsPromises.writeFile(path.join(outside, "secret.txt"), "SECRET");
      await fsPromises.symlink(path.join(outside, "secret.txt"), path.join(ws, "link.md"));
      await fsPromises.symlink(outside, path.join(ws, "linkdir"));
      const result = await materialize("see @link.md and @linkdir/secret.txt", ws);
      expect(result).toEqual([]);
    });
  });

  // Under Bun, fs.realpath reads `a\\b` as `a/b`: the check judged the decoy while the read
  // followed the link out of the workspace.
  it.skipIf(process.platform === "win32")(
    "injects nothing for an `a\\b` link out of the workspace beside an `a/b` decoy",
    async () => {
      await inWorkspace(async ({ ws, outside }) => {
        await fsPromises.writeFile(path.join(outside, "secret.txt"), "SECRET");
        await fsPromises.mkdir(path.join(ws, "a"));
        await fsPromises.writeFile(path.join(ws, "a", "b"), "DECOY");
        await fsPromises.symlink(path.join(outside, "secret.txt"), path.join(ws, "a\\b"));
        const result = await materialize("see @a\\b", ws);
        expect(result).toEqual([]);
      });
    }
  );

  it("injects one file once, however it is spelled", async () => {
    await inWorkspace(async ({ ws }) => {
      await fsPromises.mkdir(path.join(ws, "src"));
      await fsPromises.writeFile(path.join(ws, "src", "a.ts"), "a");
      const result = await materialize("@src/a.ts @./src/a.ts @src/../src/a.ts", ws);
      expect(result.map((mention) => mention.token)).toEqual(["src/a.ts"]);
    });
  });

  it("gives a note for a file over 1 MB, and shows the lines a range names", async () => {
    await inWorkspace(async ({ ws }) => {
      const lines = Array.from(
        { length: 40_000 },
        (_, index) => `line ${index + 1} ${"x".repeat(30)}`
      );
      await fsPromises.writeFile(path.join(ws, "big.log"), lines.join("\n"));
      const [whole] = await materialize("@big.log", ws);
      expect(whole?.block).toContain('omitted="');
      expect(whole?.block).not.toContain("line 1 ");
      const [ranged] = await materialize("@big.log#L30000-30001", ws);
      expect(ranged?.block.split("\n").slice(2, 4)).toEqual([lines[29_999], lines[30_000]]);
    });
  });

  it("notes the mentions past the cap instead of dropping them silently", async () => {
    await inWorkspace(async ({ ws }) => {
      const names = Array.from({ length: 12 }, (_, index) => `f${index}.md`);
      for (const name of names) await fsPromises.writeFile(path.join(ws, name), name);
      const result = await materialize(names.map((name) => `@${name}`).join(" "), ws);
      expect(result).toHaveLength(11);
      expect(result.at(-1)?.block).toContain('omitted="2 ');
    });
  });

  it("frames a file that holds a fence so the file cannot close the block", async () => {
    await inWorkspace(async ({ ws }) => {
      await fsPromises.writeFile(path.join(ws, "README.md"), "```sh\nmake\n```\n````");
      const [result] = await materialize("@README.md", ws);
      const fence = result?.block.split("\n")[1] ?? "";
      expect(fence).toBe("`````md");
    });
  });

  it("cuts a long line on a whole character", async () => {
    await inWorkspace(async ({ ws }) => {
      await fsPromises.writeFile(path.join(ws, "a.ts"), "\u20AC".repeat(2000));
      const [result] = await materialize("@a.ts", ws);
      const line = result?.block.split("\n")[2] ?? "";
      expect(line).toBe("\u20AC".repeat(1365));
      expect(result?.block).toContain('truncated="true"');
    });
  });

  it("ignores non-existent files", async () => {
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-materialize-"));

    try {
      const runtime = createRuntime({ type: "local" }, { projectPath: tmpDir });

      const result = await materializeFileAtMentions("Check @src/nonexistent.ts", {
        runtime,
        workspacePath: tmpDir,
      });

      expect(result).toHaveLength(0);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
