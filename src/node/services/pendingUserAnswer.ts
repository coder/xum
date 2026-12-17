import { askUserQuestionManager } from "@/node/services/askUserQuestionManager";
import { sandboxApprovalManager } from "@/node/services/agentSandbox/sandboxApprovalManager";

/**
 * Whether the workspace's turn waits for its user: a blocking ask_user_question or a sandbox
 * approval card is pending there. Such a turn is not stuck, so nothing may stop it for slowness.
 */
export function waitsForUserAnswer(workspaceId: string): boolean {
  return (
    askUserQuestionManager.getLatestPending(workspaceId) != null ||
    sandboxApprovalManager.hasPending(workspaceId)
  );
}
