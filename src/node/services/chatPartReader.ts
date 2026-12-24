import type { MuxMessage } from "@/common/types/message";
import type { HistoryService } from "@/node/services/historyService";
import type { StreamManager } from "@/node/services/streamManager";

type PartRef = { toolCallId: string } | { index: number };

function findPart(parts: readonly unknown[], ref: PartRef): unknown {
  if ("index" in ref) return parts[ref.index] ?? null;
  const isCall = (part: unknown) =>
    (part as { toolCallId?: unknown } | null)?.toolCallId === ref.toolCallId;
  return parts.find(isCall) ?? null;
}

/**
 * A part of a chat row, whole (`workspace.history.getPart`). The running turn comes first: its
 * partial.json lags behind it, and history holds only an empty row until the turn ends.
 */
export async function readChatPart(
  deps: {
    streamManager: Pick<StreamManager, "getStreamInfo">;
    historyService: Pick<HistoryService, "readPartial" | "iterateFullHistory">;
  },
  input: { workspaceId: string; messageId: string; part: PartRef }
): Promise<unknown> {
  const { workspaceId, messageId, part } = input;
  const stream = deps.streamManager.getStreamInfo(workspaceId);
  if (stream?.messageId === messageId) return findPart(stream.parts, part);
  const partial = await deps.historyService.readPartial(workspaceId);
  if (partial?.id === messageId) return findPart(partial.parts, part);
  let row: MuxMessage | undefined;
  // Newest first, and it stops at the row: a chat's older epochs are read only for their own parts.
  await deps.historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    row = messages.find((message) => message.id === messageId);
    return row === undefined;
  });
  return row ? findPart(row.parts, part) : null;
}
