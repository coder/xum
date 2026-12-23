import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import * as probe from "./apfsPrivateSizes";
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
    const viaLink = await measureWorkspaceStorage(path.join(checkout, "link"));
    expect(viaLink.status).toBe("unknown");
    expect(viaLink.apparentBytes).toBeUndefined();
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
    if (result.cloneDetection === "apfs") {
      // entryCount(2) < nlink(3): the outside link keeps the extents alive, so the inode is
      // counted as shared rather than reclaimable.
      expect(result.privateBytes).toBe(0);
      expect(result.sharedBytes).toBe(result.allocatedBytes);
      expect(result.sharedFileCount).toBe(1);
    } else {
      // Without APFS data no sharing is attributable, so no private/shared numbers are claimed.
      expect(result.privateBytes).toBeUndefined();
      expect(result.sharedBytes).toBeUndefined();
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  test("partial sharing counts only private blocks and rejects stale probe identities", async () => {
    const root = await createTempRoot("probe");
    const checkout = path.join(root, "checkout");
    const file = path.join(checkout, "data");
    const sizes = spyOn(probe, "apfsPrivateSizes");
    try {
      await fs.mkdir(checkout);
      await fs.writeFile(file, Buffer.alloc(64 * 1024, 7));
      const stat = await fs.lstat(file);
      const allocated = stat.blocks * 512;
      const privateBytes = 4096;
      expect(allocated).toBeGreaterThan(privateBytes);
      sizes.mockResolvedValueOnce([`${stat.ino}:1:${privateBytes}`]);
      expect(await measureWorkspaceStorage(checkout)).toMatchObject({
        cloneDetection: "apfs",
        privateBytes,
        reclaimableEstimateBytes: privateBytes,
        sharedBytes: allocated - privateBytes,
        sharedFileCount: 1,
      });

      // A hard link appeared between the directory walk and the native query.
      sizes.mockResolvedValueOnce([`${stat.ino}:2:${privateBytes}`]);
      const stale = await measureWorkspaceStorage(checkout);
      expect(stale.cloneDetection).toBe("unavailable");
      expect(stale.reclaimableEstimateBytes).toBeUndefined();

      await fs.link(file, path.join(root, "outside"));
      sizes.mockResolvedValueOnce([`${stat.ino}:2:${privateBytes}`]);
      expect(await measureWorkspaceStorage(checkout)).toMatchObject({
        privateBytes: 0,
        sharedBytes: allocated,
        reclaimableEstimateBytes: 0,
      });
    } finally {
      sizes.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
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
    if (result.cloneDetection === "apfs") {
      expect(result.privateBytes).toBe(result.allocatedBytes);
      expect(result.sharedBytes).toBe(0);
      expect(result.sharedFileCount).toBe(0);
    } else {
      expect(result.reclaimableEstimateBytes).toBeUndefined();
    }
    await fs.rm(root, { recursive: true, force: true });
  });
});

const canProbe =
  process.platform === "darwin" && spawnSync("/usr/bin/xcode-select", ["-p"]).status === 0;

describe("measureWorkspaceStorage on macOS APFS", () => {
  test.skipIf(!canProbe)(
    "an APFS clone shares its extents: allocated once, mostly shared, small private tail",
    async () => {
      const root = await createTempRoot("clone");
      const checkout = path.join(root, "checkout");
      await fs.mkdir(checkout, { recursive: true });
      const original = path.join(root, "original.bin");
      const payload = Buffer.alloc(16 * 1024 * 1024, 7);
      await fs.writeFile(original, payload);
      const clone = spawnSync("/bin/cp", ["-c", original, path.join(checkout, "clone.bin")]);
      expect(clone.status).toBe(0);

      const result = await measureWorkspaceStorage(checkout);
      expect(result.status).toBe("ok");
      expect(result.cloneDetection).toBe("apfs");
      const originalAllocation = allocationOf(root, "original.bin");
      expect(result.allocatedBytes).toBe(originalAllocation);
      // The clone family's closure cannot be proven from the checkout alone, so the shared
      // extents stay conservative: reclaimable is only the private tail, far below allocated.
      expect(result.privateBytes).toBe(0);
      expect(result.sharedBytes).toBe(originalAllocation);
      expect(result.reclaimableEstimateBytes).toBe(result.privateBytes);
      await fs.rm(root, { recursive: true, force: true });
    },
    30_000
  );

  test.skipIf(!canProbe)(
    "an empty clone contributes no allocation and is never counted shared",
    async () => {
      const root = await createTempRoot("clone-empty");
      const checkout = path.join(root, "checkout");
      await fs.mkdir(checkout, { recursive: true });
      const original = path.join(root, "original.bin");
      await fs.writeFile(original, "z".repeat(4096));
      await fs.copyFile(original, path.join(checkout, "empty.bin"), fs.constants.COPYFILE_FICLONE);
      await fs.truncate(path.join(checkout, "empty.bin"), 0);

      const result = await measureWorkspaceStorage(checkout);
      expect(result.status).toBe("ok");
      expect(result.cloneDetection).toBe("apfs");
      expect(result.allocatedBytes).toBe(0);
      expect(result.sharedFileCount).toBe(0);
      expect(result.reclaimableEstimateBytes).toBe(0);
      await fs.rm(root, { recursive: true, force: true });
    },
    30_000
  );

  test.skipIf(process.platform === "darwin")(
    "outside the probe's reach no private or shared numbers are synthesized",
    async () => {
      const root = await createTempRoot("unsupported");
      const checkout = path.join(root, "checkout");
      await fs.mkdir(checkout, { recursive: true });
      await fs.writeFile(path.join(checkout, "a.txt"), "aaaa");

      const result = await measureWorkspaceStorage(checkout);
      expect(result.status).toBe("ok");
      expect(result.cloneDetection).toBe("unsupported");
      expect(result.privateBytes).toBeUndefined();
      expect(result.sharedBytes).toBeUndefined();
      expect(result.reclaimableEstimateBytes).toBeUndefined();
      await fs.rm(root, { recursive: true, force: true });
    },
    30_000
  );

  test.skipIf(!canProbe)(
    "probe-backed clone detection reports private and shared extents",
    async () => {
      const root = await createTempRoot("apfs");
      const checkout = path.join(root, "checkout");
      await fs.mkdir(checkout, { recursive: true });
      await fs.writeFile(path.join(checkout, "a.txt"), "aaaa");

      const result = await measureWorkspaceStorage(checkout);
      expect(result.status).toBe("ok");
      expect(result.cloneDetection).toBe("apfs");
      expect(result.privateBytes).toBe(result.allocatedBytes);
      expect(result.sharedFileCount).toBe(0);
      await fs.rm(root, { recursive: true, force: true });
    }
  );
});
