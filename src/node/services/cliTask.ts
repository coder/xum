import { ORPCError } from "@orpc/server";
import { findWorkspaceEntry } from "./taskUtils";
import { isActiveWorkspaceTurnTaskStatus } from "./taskHandleStore";
import type { CliOrigin, CliRunInput, CliSendInput } from "@/common/orpc/schemas/workspaceCli";
import type { CliCallbacks, CliServices } from "@/node/services/cliReceipts";
import { parseTaskAiOverrides } from "./tools/task";

export async function createCliTask(
  services: Pick<CliServices, "taskService">,
  input: CliRunInput & { parentId: string },
  origin: CliOrigin,
  callbacks: CliCallbacks
): Promise<{ workspaceId: string; state: "queued" | "running" }> {
  const created = await services.taskService.create({
    parentWorkspaceId: input.parentId,
    kind: "agent",
    agentId: input.agentId ?? "exec",
    prompt: input.message,
    title: input.title ?? "CLI task",
    isolation: input.isolation,
    ...parseTaskAiOverrides(input),
    cli: {
      assertActive: callbacks.assertActive,
      requestId: input.requestId,
      senderWorkspaceId: origin.kind === "workspace" ? origin.workspaceId : undefined,
    },
  });
  if (!created.success) throw new ORPCError("BAD_REQUEST", { message: created.error });
  const workspaceId = created.data.taskId;
  const state = created.data.status === "queued" ? "queued" : "running";
  if (state === "running") await callbacks.started(workspaceId);
  return { workspaceId, state };
}

// A live workspace turn takes input through the ordinary send path. Only the task
// scheduler can splice a queued prompt or reactivate a finished child.
function cliGuidanceOwner(task: ReturnType<typeof findWorkspaceEntry>): string | undefined {
  const workspace = task?.workspace;
  if (
    !workspace?.parentWorkspaceId ||
    isActiveWorkspaceTurnTaskStatus(workspace.taskExecutionStatus)
  )
    return undefined;
  if (workspace.taskStatus === "starting")
    throw new ORPCError("BAD_REQUEST", { message: "Task is starting. Wait for the first turn." });
  return workspace.taskStatus == null ? undefined : workspace.parentWorkspaceId;
}

export async function sendCliTaskMessage(
  services: Pick<CliServices, "taskService" | "config">,
  input: CliSendInput,
  origin: CliOrigin,
  callbacks: CliCallbacks
): Promise<"queued" | "running" | undefined> {
  const ownerId = cliGuidanceOwner(
    findWorkspaceEntry(services.config.loadConfigOrDefault(), input.workspaceId)
  );
  if (!ownerId) return undefined;
  // The owner controls scheduling only. A different sender's words and identity are
  // carried in the untrusted payload, never in an ancestor-authored instruction.
  const result = await services.taskService.sendCliTaskGuidance(
    ownerId,
    input,
    origin,
    callbacks.assertActive
  );
  if (!result.success)
    throw new ORPCError("BAD_REQUEST", {
      message:
        "message" in result.error ? (result.error.message ?? result.error.code) : result.error.code,
    });
  if (result.data.delivery === "queued") return "queued";
  await callbacks.started(input.workspaceId);
  return "running";
}
