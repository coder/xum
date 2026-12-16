import { afterEach, describe, expect, mock, test } from "bun:test";
import { createMuxMessage } from "@/common/types/message";
import { createTestHistoryService } from "./testHistoryService";
import { createMockAIService, createWorkspaceServiceForTest } from "./workspaceService.testHarness";

// Prompt-cache keep-warm resends a workspace's last Anthropic request. Once the history that
// request was built from is replaced, or the workspace goes away, that prefix is stale and must
// be forgotten (law "stale prefixes stay cold" in promptCacheKeepWarm/promptCacheKeepWarm.tear.test.ts).

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serviceWithKeepWarm() {
  const { config, historyService, cleanup } = await createTestHistoryService();
  cleanups.push(cleanup);
  const service = createWorkspaceServiceForTest({
    config,
    historyService,
    aiService: createMockAIService({ isStreaming: mock(() => false) }),
  });
  const forgotten: string[] = [];
  service.setPromptCacheKeepWarm({ forget: (workspaceId) => void forgotten.push(workspaceId) });
  return { service, historyService, forgotten };
}

describe("WorkspaceService prompt-cache keep-warm", () => {
  test("a truncation and a full clear forget the workspace's prefix", async () => {
    const { service, historyService, forgotten } = await serviceWithKeepWarm();
    for (const [id, text] of [
      ["first", "a first row that is several times longer than the row that follows it"],
      ["second", "short"],
    ]) {
      await historyService.appendToHistory("ws", createMuxMessage(id, "user", text));
    }
    expect((await service.truncateHistory("ws", 0.5)).success).toBe(true);
    expect(forgotten).toEqual(["ws"]);
    expect((await service.truncateHistory("ws")).success).toBe(true);
    expect(forgotten).toEqual(["ws", "ws"]);
  });

  test("disposing a session (archive, removal) forgets the workspace's prefix", async () => {
    const { service, forgotten } = await serviceWithKeepWarm();
    service.getOrCreateSession("ws");
    await service.disposeSession(" ws ");
    expect(forgotten).toEqual(["ws"]);
  });
});
