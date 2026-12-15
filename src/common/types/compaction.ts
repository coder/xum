export interface CompactionCompletionMetadata {
  workspaceId: string;
  summaryMessageId: string;
  summaryHistorySequence: number;
  compactionEpoch: number;
  /**
   * getMessagesForCompactionEpoch skips rows at or below it when it is a safe integer, so
   * deleting the boundary row cannot widen the epoch. An unsafe value such as 1e300 bounds
   * nothing, and the boundary row's position alone bounds the epoch.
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
