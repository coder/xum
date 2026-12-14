import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import { log } from "@/node/services/log";
import { bashOutputDir } from "@/node/services/tools/bashOutput";
import { reclaimRetiredKindBlobs } from "@/node/utils/journal/blobReclamation";
import { sharedDurableEventJournal } from "@/node/utils/journal/durableEventJournal";

/**
 * Discards the state a workspace's tools derived from its transcript, at a context-discard
 * boundary (a full clear, a context reset, a destructive history replace): the full outputs
 * bash-only calls saved, which the agent sandbox opens to later calls. Throws when they are not
 * discarded, so the boundary fails.
 *
 * Also deletes the blobs the removed code_execution sandbox left in the journal (vars snapshots,
 * result handles). Nothing reads them, so a failure there only logs.
 */
export async function discardDerivedContextState(sessionDir: string): Promise<void> {
  await nodeHostFiles.promises.rm(bashOutputDir(sessionDir), { recursive: true, force: true });
  try {
    await reclaimRetiredKindBlobs(sharedDurableEventJournal(sessionDir), {
      createSessionDir: false,
    });
  } catch (error) {
    log.warn("Failed to delete retired sandbox blobs", { sessionDir, error });
  }
}
