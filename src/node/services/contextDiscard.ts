import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import { sandboxHostService } from "@/node/services/sandbox/sandboxHostService";
import { bashOutputDir } from "@/node/services/tools/bashOutput";

/**
 * Discards the state a workspace's tools derived from its transcript, at a context-discard
 * boundary (a full clear, a context reset, a destructive history replace): the RLM sandbox kernel
 * state, and the full outputs bash-only calls saved, which the agent sandbox opens to later calls.
 * Throws when either is not discarded, so the boundary fails as it does for the kernel.
 */
export async function discardDerivedContextState(
  workspaceId: string,
  sessionDir: string
): Promise<void> {
  await sandboxHostService.discardScope(workspaceId, sessionDir);
  await nodeHostFiles.promises.rm(bashOutputDir(sessionDir), { recursive: true, force: true });
}
