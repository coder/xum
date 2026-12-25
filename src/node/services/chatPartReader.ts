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
 * Parts of a chat row, whole (`workspace.history.getParts`). The running turn comes first: its
 * partial.json lags behind it, and history holds only an empty row until the turn ends.
 */
export async function readChatParts(
  deps: {
    streamManager: Pick<StreamManager, "getStreamInfo">;
    historyService: Pick<HistoryService, "readPartial" | "iterateFullHistory">;
  },
  input: { workspaceId: string; messageId: string; parts: PartRef[] }
): Promise<unknown[]> {
  const { workspaceId, messageId } = input;
  const from = (parts: readonly unknown[]) => input.parts.map((ref) => findPart(parts, ref));
  const stream = deps.streamManager.getStreamInfo(workspaceId);
  if (stream?.messageId === messageId) return from(stream.parts);
  const partial = await deps.historyService.readPartial(workspaceId);
  if (partial?.id === messageId) return from(partial.parts);
  let row: MuxMessage | undefined;
  // Newest first, and it stops at the row: a chat's older epochs are read only for their own parts.
  await deps.historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    row = messages.find((message) => message.id === messageId);
    return row === undefined;
  });
  return from(row?.parts ?? []);
}
