import type { DisplayOnlyFilePart } from "@/common/utils/attachments/displayOnlyFileParts";

/** AI SDK media part shape tools emit for model-visible attachments. */
export interface AISDKMediaPart {
  type: "media";
  data: string;
  mediaType: string;
  /** Untrusted optional metadata: persisted rows and MCP outputs may carry any
   * shape here: recognition ignores it (r24) and consumers drop non-strings
   * (r25) instead of throwing during provider-request preparation. */
  filename?: unknown;
}

/**
 * Original attachment-carrying parts a tool result can produce: model
 * attachments (media) and user-preview-only files (display_file).
 *
 * Shared across the IPC boundary: the backend extracts them from tool results
 * and the renderer renders them, so both sides must agree on the union
 * (AGENTS.md: import shared types instead of duplicating definitions around
 * the boundary).
 */
export type ToolAttachmentPart = AISDKMediaPart | DisplayOnlyFilePart;

export function isMediaPart(value: unknown): value is AISDKMediaPart {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const record = value as Record<string, unknown>;
  // Optional metadata must not gate recognition (r24): a persisted leaf with
  // e.g. filename:null must still be recognized and stripped, or its retained
  // base64 would ride raw in provider-visible JSON.
  return (
    record.type === "media" &&
    typeof record.data === "string" &&
    typeof record.mediaType === "string"
  );
}
