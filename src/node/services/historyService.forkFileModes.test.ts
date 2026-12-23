import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs/promises";
import * as path from "path";
import { CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME } from "@/common/constants/paths";
import { createMuxMessage } from "@/common/types/message";
import { createTestHistoryService } from "./testHistoryService";

// History files stay 0o600 (Q2). The file-modes law of historyLoad.tear.test.ts judges appends,
// removals and rotations; a fork's copy is none of those, so this test pins the mode of the files
// it creates.
describe.skipIf(process.platform === "win32")("fork history copy file modes", () => {
  let store: Awaited<ReturnType<typeof createTestHistoryService>>;
  let umask: number;
  beforeEach(async () => {
    // Under umask 022 a file created without a mode is 0o644, so a missing mode shows.
    umask = process.umask(0o022);
    store = await createTestHistoryService();
  });
  afterEach(async () => {
    process.umask(umask);
    await store.cleanup();
  });

  test("the fork's chat.jsonl and archive are created at 0o600", async () => {
    const service = store.historyService;
    const source = "fork-source";
    for (const [id, role] of [
      ["m0", "user"],
      ["m1", "assistant"],
    ] as const)
      expect((await service.appendToHistory(source, createMuxMessage(id, role, id))).success).toBe(
        true
      );
    const boundary = createMuxMessage("b1", "assistant", "Summary 1", {
      compactionBoundary: true,
      compacted: "user",
      compactionEpoch: 1,
    });
    expect((await service.appendToHistory(source, boundary)).success).toBe(true);
    expect(
      (await service.appendToHistory(source, createMuxMessage("m2", "user", "m2"))).success
    ).toBe(true);

    expect((await service.copyHistorySnapshotToNewWorkspace(source, "fork-target")).success).toBe(
      true
    );
    const modes: Record<string, number> = {};
    for (const name of [CHAT_FILE_NAME, CHAT_ARCHIVE_FILE_NAME]) {
      const stat = await fs.stat(path.join(store.config.sessionsDir, "fork-target", name));
      modes[name] = stat.mode & 0o777;
    }
    expect(modes).toEqual({ [CHAT_FILE_NAME]: 0o600, [CHAT_ARCHIVE_FILE_NAME]: 0o600 });
  });
});
