import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs/promises";
import { DisposableTempDir } from "@/node/services/tempDir";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { TestTempDir } from "@/node/services/tools/testHelpers";

/**
 * The oracle gap check (@tanstack/oracles, capture-setup.mjs `installRandom`) seeds Math.random
 * and crypto.randomUUID by the test's key, so every mutant's copy of a test draws the same
 * values, and two copies that run at once differ only by the clock. Each root here is made as such
 * a copy would make it: from the same draws, in the same millisecond. Two roots that share a path
 * mix their files, and one copy's cleanup removes the other's history.
 */
async function asSeededCopy<T>(make: () => T | Promise<T>): Promise<T> {
  let state = 1;
  const random = spyOn(Math, "random").mockImplementation(() => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  });
  const uuid = spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () => "00000000-0000-4000-8000-000000000000"
  );
  const now = spyOn(Date, "now").mockReturnValue(1_797_326_375_436);
  try {
    return await make();
  } finally {
    random.mockRestore();
    uuid.mockRestore();
    now.mockRestore();
  }
}

describe("temp roots under the gap check's seeded randomness", () => {
  test("two createTestHistoryService roots made from the same draws in one millisecond are distinct", async () => {
    const first = await asSeededCopy(() => createTestHistoryService());
    const second = await asSeededCopy(() => createTestHistoryService());
    try {
      expect(second.tempDir).not.toBe(first.tempDir);
      await second.cleanup();
      expect((await fs.stat(first.tempDir)).isDirectory()).toBe(true);
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
  });

  test("two DisposableTempDir roots made from the same draws in one millisecond are distinct", async () => {
    using first = await asSeededCopy(() => new DisposableTempDir("seeded-copy"));
    const second = await asSeededCopy(() => new DisposableTempDir("seeded-copy"));
    expect(second.path).not.toBe(first.path);
    second[Symbol.dispose]();
    expect((await fs.stat(first.path)).isDirectory()).toBe(true);
  });

  test("two TestTempDir roots made from the same draws in one millisecond are distinct", async () => {
    using first = await asSeededCopy(() => new TestTempDir("seeded-copy"));
    const second = await asSeededCopy(() => new TestTempDir("seeded-copy"));
    expect(second.path).not.toBe(first.path);
    second[Symbol.dispose]();
    expect((await fs.stat(first.path)).isDirectory()).toBe(true);
  });
});
