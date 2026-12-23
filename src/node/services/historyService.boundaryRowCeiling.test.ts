import { describe, expect, spyOn, test } from "bun:test";
import { SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES } from "@/common/constants/contextBudget";
import * as historyScanner from "@/node/services/historyScanner";
import { createTestHistoryService } from "@/node/services/testHistoryService";

// HistoryServiceParts.boundaryRowCeiling exists so historyLoad.tear.test.ts can drive boundaries
// over the ceiling cheaply; a service built without it must scan with the production constant.
describe("HistoryService boundary row ceiling", () => {
  test("a service built without parts scans with SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES", async () => {
    const { historyService, cleanup } = await createTestHistoryService();
    const provider = spyOn(historyScanner, "readProviderHistory");
    const window = spyOn(historyScanner, "readProviderHistoryWindow");
    try {
      const appended = await historyService.appendToHistory("ws", {
        id: "u1",
        role: "user",
        parts: [{ type: "text", text: "hello" }],
        metadata: {},
      });
      expect(appended.success).toBe(true);
      expect((await historyService.getHistoryFromLatestBoundary("ws")).success).toBe(true);
      const windowed = await historyService.getHistoryWindowFromLatestBoundary("ws", {
        maxRows: 10,
        maxBytes: 1_000_000,
      });
      expect(windowed.success).toBe(true);
      const limits = [...provider.mock.calls, ...window.mock.calls].map((call) => call[3]);
      expect(provider).toHaveBeenCalled();
      expect(window).toHaveBeenCalled();
      for (const passed of limits)
        expect(passed).toEqual({ boundaryRowCeiling: SESSION_HISTORY_MAX_BOUNDARY_ROW_BYTES });
    } finally {
      provider.mockRestore();
      window.mockRestore();
      await cleanup();
    }
  });
});
