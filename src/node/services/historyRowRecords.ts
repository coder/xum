import type { MuxMessage, MuxMetadata } from "@/common/types/message";

import type { HistoryService } from "./historyService";
import { log } from "./log";

/**
 * Adds request records (`fields`) to the metadata of a chat.jsonl row a request was built from,
 * before the request goes out: decision D4 A's MCP Apps context anchor, decision F16 A's
 * [CONTINUE] mark. Self-healing: a failed write only costs the prompt cache, so it is logged and
 * never thrown, and the request still goes out.
 */
export async function recordOnHistoryRow(
  historyService: Pick<HistoryService, "updateHistory">,
  workspaceId: string,
  row: MuxMessage,
  fields: Partial<MuxMetadata>
): Promise<void> {
  const result = await historyService.updateHistory(workspaceId, {
    ...row,
    metadata: { ...row.metadata, ...fields },
  });
  if (!result.success) {
    log.warn("Could not record a request record on its history row", {
      workspaceId,
      rowId: row.id,
      fields: Object.keys(fields),
      error: result.error,
    });
  }
}
