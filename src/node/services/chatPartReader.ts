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

interface PartReaderDeps {
  streamManager: Pick<StreamManager, "getStreamInfo">;
  historyService: Pick<HistoryService, "readPartial" | "iterateFullHistory">;
}

/**
 * A chat row's parts. The running turn comes first: its partial.json lags behind it, and history
 * holds only an empty row until the turn ends.
 */
export async function readRowParts(
  deps: PartReaderDeps,
  { workspaceId, messageId }: { workspaceId: string; messageId: string }
): Promise<MuxMessage["parts"]> {
  const stream = deps.streamManager.getStreamInfo(workspaceId);
  if (stream?.messageId === messageId) return stream.parts;
  const partial = await deps.historyService.readPartial(workspaceId);
  if (partial?.id === messageId) return partial.parts;
  let row: MuxMessage | undefined;
  // Newest first, and it stops at the row: a chat's older epochs are read only for their own parts.
  await deps.historyService.iterateFullHistory(workspaceId, "backward", (messages) => {
    row = messages.find((message) => message.id === messageId);
    return row === undefined;
  });
  return row?.parts ?? [];
}

/** The named parts of a chat row, whole (`workspace.history.getParts`). */
export async function readChatParts(
  deps: PartReaderDeps,
  input: { workspaceId: string; messageId: string; parts: PartRef[] }
): Promise<unknown[]> {
  const parts = await readRowParts(deps, input);
  return input.parts.map((ref) => findPart(parts, ref));
}
