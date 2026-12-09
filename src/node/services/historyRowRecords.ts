import type { MuxMessage, MuxMetadata } from "@/common/types/message";
import type { Result } from "@/common/types/result";

import { log } from "./log";

/**
 * The one chat.jsonl write a request record needs (HistoryService.updateHistory). Records depend
 * on this port, not on HistoryService, so the request code that writes them stays apart from the
 * history write path, which the history-load oracle answers for.
 */
export interface HistoryRowWriter {
  updateHistory(workspaceId: string, message: MuxMessage): Promise<Result<void>>;
}

/**
 * Adds request records (`fields`) to the metadata of a chat.jsonl row a request was built from,
 * before the request goes out: decision D4 A's MCP Apps context anchor, decision F16 A's
 * [CONTINUE] mark. Records hold primitive values, compared with `===`. Self-healing: a failed
 * write only costs the prompt cache, so it is logged and never thrown, and the request still goes
 * out.
 */
export async function recordOnHistoryRow(
  historyService: HistoryRowWriter,
  workspaceId: string,
  row: MuxMessage,
  fields: Partial<MuxMetadata>
): Promise<void> {
  // A row that holds every record already costs no chat.jsonl write: callers record what each
  // request sent, and most requests repeat the records an earlier one wrote.
  const metadata: Partial<MuxMetadata> = row.metadata ?? {};
  const keys = Object.keys(fields) as Array<keyof MuxMetadata>;
  if (keys.every((key) => metadata[key] === fields[key])) return;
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
