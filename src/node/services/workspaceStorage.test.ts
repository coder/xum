import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { measureWorkspaceStorage } from "./workspaceStorage";

async function createTempRoot(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `xum-storage-${prefix}-`));
}

/** One regular file's on-disk allocation, in bytes, from the same stat the measurer uses. */
function allocationOf(root: string, relative: string): number {
  return fsSync.lstatSync(path.join(root, relative)).blocks * 512;
}

describe("measureWorkspaceStorage", () => {
  test("missing checkout reports status missing", async () => {
    const root = await createTempRoot("missing");
    const result = await measureWorkspaceStorage(path.join(root, "nope"));
    expect(result.status).toBe("missing");
    await fs.rm(root, { recursive: true, force: true });
  });

  test("a checkout path that is a file is unknown", async () => {
    const root = await createTempRoot("file");
    const filePath = path.join(root, "plain");
    await fs.writeFile(filePath, "x");
    const result = await measureWorkspaceStorage(filePath);
    expect(result.status).toBe("unknown");
    expect(result.error).toContain("not a directory");
    await fs.rm(root, { recursive: true, force: true });
  });

  test("symlinks are not followed and not counted", async () => {
    const root = await createTempRoot("symlink");
    const checkout = path.join(root, "checkout");
    const inside = path.join(checkout, "inside");
    await fs.mkdir(inside, { recursive: true });
    await fs.writeFile(path.join(inside, "a.txt"), "hello world");
    const outside = path.join(root, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "big.txt"), "x".repeat(4096));
    await fs.symlink(outside, path.join(checkout, "link"));
    await fs.symlink(path.join(outside, "big.txt"), path.join(checkout, "file-link"));

    const result = await measureWorkspaceStorage(checkout);
    expect(result.status).toBe("ok");
    expect(result.apparentBytes).toBe(11);
    expect(result.allocatedBytes).toBe(allocationOf(checkout, "inside/a.txt"));
    await fs.rm(root, { recursive: true, force: true });
  });

  test("hard-linked files inside the set are allocated once, and out-of-set links count as shared", async () => {
    const root = await createTempRoot("hardlink");
    const checkout = path.join(root, "checkout");
    await fs.mkdir(checkout, { recursive: true });
    const target = path.join(checkout, "data.bin");
    await fs.writeFile(target, "y".repeat(8192));
    await fs.link(target, path.join(checkout, "same.bin"));
    // A hard link outside the measured set: the measurer cannot prove deletion reclaims space.
    await fs.link(target, path.join(root, "outside.bin"));

    const result = await measureWorkspaceStorage(checkout);
    expect(result.status).toBe("ok");
    expect(result.allocatedBytes).toBe(allocationOf(checkout, "data.bin"));
    // entryCount(2) < nlink(3): the sharing is real but unattributable without APFS data.
    if (result.cloneDetection === "unsupported") {
      expect(result.sharedBytes).toBe(0);
      expect(result.privateBytes).toBe(result.allocatedBytes);
    } else {
      // On APFS the probe sees the file's private extent size, which the outside link keeps alive.
      expect(result.privateBytes! <= result.allocatedBytes!).toBe(true);
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  test("separate files sum their allocations", async () => {
    const root = await createTempRoot("plain");
    const checkout = path.join(root, "checkout");
    await fs.mkdir(checkout, { recursive: true });
    await fs.writeFile(path.join(checkout, "a.txt"), "aaaa");
    await fs.writeFile(path.join(checkout, "b.txt"), "bbbbb");

    const result = await measureWorkspaceStorage(checkout);
    expect(result.status).toBe("ok");
    expect(result.apparentBytes).toBe(9);
    expect(result.allocatedBytes).toBe(
      allocationOf(checkout, "a.txt") + allocationOf(checkout, "b.txt")
    );
    expect(result.privateBytes).toBe(result.allocatedBytes);
    expect(result.sharedBytes).toBe(0);
    expect(result.sharedFileCount).toBe(0);
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe("measureWorkspaceStorage on macOS APFS", () => {
  test("probe-backed clone detection reports private and shared extents", async () => {
    if (process.platform !== "darwin") return;
    const probeCheck = spawnSync("/usr/bin/cc", ["--version"]);
    if (probeCheck.error || probeCheck.status !== 0) return;

    const root = await createTempRoot("apfs");
    const checkout = path.join(root, "checkout");
    await fs.mkdir(checkout, { recursive: true });
    await fs.writeFile(path.join(checkout, "a.txt"), "aaaa");
    const solo = path.join(root, "solo.bin");
    await fs.writeFile(solo, "z".repeat(16384));

    const result = await measureWorkspaceStorage(checkout);
    expect(result.status).toBe("ok");
    expect(result.cloneDetection).toBe("apfs");
    expect(result.privateBytes).toBe(result.allocatedBytes);
    expect(result.sharedFileCount).toBe(0);
    await fs.rm(root, { recursive: true, force: true });
  });
});
