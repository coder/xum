export interface CompactionCompletionMetadata {
  workspaceId: string;
  summaryMessageId: string;
  summaryHistorySequence: number;
  compactionEpoch: number;
  /**
   * No longer read: getMessagesForCompactionEpoch bounds the epoch by the boundary row's
   * position. Still written because an older binary that retries a persisted harvest record
   * bounds the epoch by it.
   */
  previousBoundaryHistorySequence?: number;
  compactionRequestMessageId: string;
  /**
   * Number of preserved-tail copies (continuous compaction) appended after the
   * boundary. When > 0 the summary is no longer the last history row, so
   * follow-up dispatch must target it by ID instead of "last message".
   * Optional so persisted legacy records (memory harvest) stay valid.
   */
  preservedTailMessageCount?: number;
}
