import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "fs/promises";
import { chmodSync, statSync } from "fs";
import * as fsNamespace from "node:fs";
import * as fsPromisesNamespace from "node:fs/promises";
import path from "path";
import os from "os";
import {
  ensurePrivateDir,
  ensurePrivateDirSync,
  realpathKeepingBackslash,
  realpathKeepingBackslashSync,
} from "./fs";

describe("ensurePrivateDir", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mux-fs-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("should create directory with mode 0o700", async () => {
    const dir = path.join(tmpDir, "private");
    await ensurePrivateDir(dir);
    const stat = await fs.stat(dir);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  it("should tighten permissions on pre-existing directories", async () => {
    const dir = path.join(tmpDir, "existing");
    await fs.mkdir(dir);
    await fs.chmod(dir, 0o755);

    await ensurePrivateDir(dir);

    const stat = await fs.stat(dir);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  it("should be idempotent (no error on second call)", async () => {
    const dir = path.join(tmpDir, "twice");
    await ensurePrivateDir(dir);
    await ensurePrivateDir(dir); // should not throw
  });

  it("should create nested directories", async () => {
    const dir = path.join(tmpDir, "a/b/c");
    await ensurePrivateDir(dir);
    const stat = await fs.stat(dir);
    expect(stat.mode & 0o777).toBe(0o700);
  });
});

describe("ensurePrivateDirSync", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mux-fs-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("should create directory with mode 0o700", () => {
    const dir = path.join(tmpDir, "private-sync");
    ensurePrivateDirSync(dir);
    const stat = statSync(dir);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  it("should tighten permissions on pre-existing directories", () => {
    const dir = path.join(tmpDir, "existing-sync");
    ensurePrivateDirSync(dir);
    chmodSync(dir, 0o755);

    ensurePrivateDirSync(dir);

    const stat = statSync(dir);
    expect(stat.mode & 0o777).toBe(0o700);
  });
});

// Both twins behind one async signature, so each law below holds for each. `stubRealpath` makes
// the fs.realpath that the twin stands in for return `result` once.
const REALPATH_TWINS = [
  {
    name: "realpathKeepingBackslash",
    resolve: realpathKeepingBackslash,
    stubRealpath: (result: string) =>
      spyOn(fsPromisesNamespace, "realpath").mockImplementationOnce((() =>
        Promise.resolve(result)) as unknown as typeof fsPromisesNamespace.realpath),
  },
  {
    name: "realpathKeepingBackslashSync",
    resolve: (target: string) => Promise.resolve().then(() => realpathKeepingBackslashSync(target)),
    stubRealpath: (result: string) =>
      spyOn(fsNamespace, "realpathSync").mockImplementationOnce(
        (() => result) as unknown as typeof fsNamespace.realpathSync
      ),
  },
];

async function errorCode(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return "resolved";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
}

// A backslash is an ordinary name character on POSIX; Windows reads it as a separator. Under Bun,
// fs.realpath reads `a\b` as `a/b` (Node keeps it), which these laws guard against.
for (const twin of REALPATH_TWINS) {
  describe.skipIf(process.platform === "win32")(twin.name, () => {
    let root: string;
    const at = (...names: string[]) => path.join(root, ...names);

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mux-realpath-")));
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it("resolves an `a\\b` link to its target, not to an `a/b` decoy", async () => {
      await fs.mkdir(at("a"));
      await fs.writeFile(at("a", "b"), "decoy");
      await fs.mkdir(at("outside"));
      await fs.writeFile(at("outside", "secret"), "secret");
      await fs.symlink(at("outside", "secret"), at("a\\b"));
      await fs.mkdir(at("c"));
      await fs.writeFile(at("c", "d"), "decoy");
      await fs.writeFile(at("c\\d"), "plain");

      expect({
        link: await twin.resolve(at("a\\b")),
        file: await twin.resolve(at("c\\d")),
      }).toEqual({ link: at("outside", "secret"), file: at("c\\d") });
    });

    it("follows a chain of links through backslash names", async () => {
      await fs.mkdir(at("real\\dir"));
      await fs.writeFile(at("real\\dir", "f\\g"), "end");
      await fs.symlink("real\\dir", at("two\\link"));
      await fs.symlink(at("two\\link"), at("one\\link"));
      // The slash spellings, which a resolver that drops the backslash would find instead.
      await fs.mkdir(at("one", "link"), { recursive: true });
      await fs.writeFile(at("one", "link", "f\\g"), "decoy");

      expect(await twin.resolve(at("one\\link", "f\\g"))).toBe(at("real\\dir", "f\\g"));
    });

    it("applies `..` to the folder a link resolves to, as the kernel does", async () => {
      await fs.mkdir(at("deep", "inner"), { recursive: true });
      await fs.writeFile(at("deep", "f\\x"), "kernel");
      await fs.writeFile(at("f\\x"), "lexical");
      await fs.symlink(path.join("deep", "inner"), at("up\\link"));

      expect(await twin.resolve(`${root}/up\\link/../f\\x`)).toBe(at("deep", "f\\x"));
    });

    it("resolves a relative path against the working folder", async () => {
      await fs.writeFile(at("rel\\file"), "x");
      const cwd = process.cwd();
      process.chdir(root);
      try {
        expect(await twin.resolve("rel\\file")).toBe(at("rel\\file"));
      } finally {
        process.chdir(cwd);
      }
    });

    it("fails with the codes realpath(3) gives", async () => {
      await fs.writeFile(at("file\\x"), "x");
      await fs.symlink("loop\\2", at("loop\\1"));
      await fs.symlink("loop\\1", at("loop\\2"));
      await fs.symlink("nowhere", at("dangling\\link"));
      const cases: Array<[string, string]> = [
        [at("missing\\name"), "ENOENT"],
        [at("dangling\\link"), "ENOENT"],
        [at("file\\x", "under"), "ENOTDIR"],
        [`${at("file\\x")}/`, "ENOTDIR"],
        [`${at("file\\x")}/..`, "ENOTDIR"],
        [at("loop\\1"), "ELOOP"],
      ];

      const codes: Record<string, unknown> = {};
      for (const [target] of cases) {
        codes[target] = await errorCode(() => twin.resolve(target));
      }
      expect(codes).toEqual(Object.fromEntries(cases));
    });

    it("hands a path without a backslash to fs.realpath, so it resolves as fs.realpath does", async () => {
      await fs.mkdir(at("plain"));
      const stub = twin.stubRealpath("/what/fs.realpath/returned");
      try {
        expect(await twin.resolve(at("plain"))).toBe("/what/fs.realpath/returned");
        expect(stub).toHaveBeenCalledWith(at("plain"));
      } finally {
        stub.mockRestore();
      }
    });
  });
}
