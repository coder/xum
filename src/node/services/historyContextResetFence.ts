import { CONTEXT_BOUNDARY_KINDS } from "@/common/constants/contextBoundary";
import type { MuxMessage } from "@/common/types/message";
import { getContextBoundaryKind } from "@/common/utils/messages/compactionBoundary";
import type { ContinuousCompactionJournalStore } from "./continuousCompactionJournal";

/** What a history publication tells the fence: its ownership check and generation receipt. */
export interface ContextResetFencePublication {
  assertStillOwned: () => Promise<void>;
  isCurrent: () => boolean;
  onGenerationAdvanced?: (generation: string) => undefined;
}

/**
 * Context-reset fencing, apart from the history service that appends the rows.
 *
 * A reset (or rollover) row discards the context every compactor captured before it, a foreign
 * backend's included, so the compaction generation must advance before the row lands, under the
 * same history lock: a failed generation write then cannot leave a durable reset open to a stale
 * summary's publication. HistoryService appends rows and holds the lock; the fence owns what a
 * reset invalidates.
 */
export interface HistoryContextResetFence {
  /**
   * Call under the history lock, after admission and before `messages` are appended. Without a
   * publication, `assertStillOwned` is the lock's own check, so a holder that lost the lock stops
   * before it advances the generation of the successor's journal.
   */
  beforeAppend(
    workspaceId: string,
    messages: readonly MuxMessage[],
    publication?: ContextResetFencePublication,
    assertStillOwned?: () => Promise<void>
  ): Promise<void>;
}

/** The fence over each workspace's continuous-compaction journal. */
export class JournalContextResetFence implements HistoryContextResetFence {
  constructor(
    private readonly journalFor: (workspaceId: string) => ContinuousCompactionJournalStore
  ) {}

  async beforeAppend(
    workspaceId: string,
    messages: readonly MuxMessage[],
    publication?: ContextResetFencePublication,
    assertStillOwned?: () => Promise<void>
  ): Promise<void> {
    if (
      !messages.some((message) => getContextBoundaryKind(message) === CONTEXT_BOUNDARY_KINDS.RESET)
    )
      return;
    // If later history staging loses ownership, keep this conservative fence: it may require
    // recomputing a summary, but only the history receipt accepts input.
    await this.journalFor(workspaceId).advanceGenerationUnderHistoryLock(
      publication?.onGenerationAdvanced,
      publication?.assertStillOwned ?? assertStillOwned,
      publication?.isCurrent
    );
  }
}
