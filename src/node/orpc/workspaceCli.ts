import { eventIterator, ORPCError, os } from "@orpc/server";
import { z } from "zod";
import {
  CliLogEntrySchema,
  CliReceiptSchema,
  CliRunCallSchema,
  CliSendSchema,
  CliStatusSchema,
  CliTargetSchema,
  CliWorkspaceSchema,
  type CliOrigin,
  type CliReceipt,
  type CliRunCall,
} from "@/common/orpc/schemas/workspaceCli";
import type { OnChatEvent } from "@/common/orpc/types";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import { isWorkspaceActivityBusy } from "@/common/utils/workspaceActivity";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import { isCliOutcome, type CliReceipts, type CliServices } from "@/node/services/cliReceipts";
import { sendCliMessage } from "@/node/services/cliSend";
import { createCliWorkspace } from "@/node/services/cliRun";
import type { XumToolBridgeService } from "@/node/services/xumToolBridge/xumToolBridgeService";
import { createReplayBufferedStreamMessageRelay } from "@/node/services/replayBufferedStreamMessageRelay";
import { subscriptionIterable } from "./streamBridge";
import { inFlightProcedureMiddleware } from "./inFlightProcedures";
import { workspaceToolProcedure, type ToolHandoffs } from "./workspaceTool";
import type { ORPCContext } from "./context";

export interface WorkspaceCliContext {
  origin: CliOrigin;
  tools: XumToolBridgeService;
  services: CliServices;
  receipts: CliReceipts;
  assertActive: () => void;
  accessSignal: AbortSignal;
  expiresAt?: number;
  toolHandoffs: ToolHandoffs;
  serverService?: ORPCContext["serverService"];
  persistent: boolean;
}

function findActiveTarget(context: WorkspaceCliContext, id: string) {
  const row = findWorkspaceEntry(context.services.config.loadConfigOrDefault(), id)?.workspace;
  return row && !isWorkspaceArchived(row.archivedAt, row.unarchivedAt) ? row : undefined;
}

function activeTarget(context: WorkspaceCliContext, id: string) {
  const row = findActiveTarget(context, id);
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Workspace not found or archived" });
  return row;
}

// Workspace shells can organize local runs, but a workspace binding is not permission to
// start or stop remote compute. Check the resolved runtime, including legacy metadata.
async function requireLifecycleAccess(context: WorkspaceCliContext, workspaceId: string) {
  if (context.origin.kind === "person") return;
  const target = await context.services.config.getWorkspaceMetadataById(workspaceId, {
    probeCheckouts: false,
  });
  context.assertActive();
  if (!target) throw new ORPCError("NOT_FOUND", { message: "Workspace not found" });
  const { type } = target.runtimeConfig;
  if (type !== "local" && type !== "worktree") {
    throw new ORPCError("FORBIDDEN", {
      message:
        "Workspace shells can only archive or restore Local and Worktree workspaces. Use the app for other runtimes.",
    });
  }
}

function requireDetachable({ origin, persistent, services }: WorkspaceCliContext, notify: boolean) {
  if (!persistent)
    throw new ORPCError("BAD_REQUEST", {
      message: "This Xum process is private and can end before the run does. Add --wait.",
    });
  if (!notify || origin.kind !== "workspace") return;
  // A sub-agent's report waits for its own processes, and for no run that it left behind: its
  // parent would get an interim report as the final one.
  const config = services.config.loadConfigOrDefault();
  if (findWorkspaceEntry(config, origin.workspaceId)?.workspace.parentWorkspaceId != null)
    throw new ORPCError("BAD_REQUEST", {
      message: "You are a sub-agent, and your report does not wait for a detached run. Add --wait.",
    });
}

async function submitRun(context: WorkspaceCliContext, { notify, ...input }: CliRunCall) {
  const { services, origin, receipts, assertActive } = context;
  if (input.detach) requireDetachable(context, notify === true);
  const wake = notify
    ? services.taskService.cliRunWakes.forRun(input.requestId, origin)
    : undefined;
  const receipt = await receipts.submit(
    { kind: "run", input },
    origin,
    async (callbacks) => {
      if (input.parentId) activeTarget(context, input.parentId);
      const { workspaceId, initialSettings } = await createCliWorkspace(
        services,
        input,
        assertActive
      );
      try {
        // Before the work starts, so no crash can lose the wake. The receipt comes first, because
        // a drain reads it for every wake it finds.
        await callbacks.created(workspaceId);
        await wake?.expect();
        const state = await sendCliMessage(
          services,
          {
            workspaceId,
            requestId: input.requestId,
            message: input.message,
            initialSettings,
          },
          origin,
          callbacks
        );
        return { workspaceId, state };
      } catch (error) {
        await wake?.cancel();
        await callbacks.finish({
          workspaceId,
          requestId: input.requestId,
          state: "failed",
          error: "Workspace created, but the initial message was not accepted.",
        });
        throw error;
      }
    },
    assertActive
  );
  // The command prints this failure and exits with 1. A wake would only repeat it.
  if ("error" in receipt) await wake?.cancel();
  return receipt;
}

// Only a live foreground bash can lend its model slot. The trace is not a part of the
// request identity: reconnecting, detaching or watching the receipt cannot change the work.
function lendForegroundSlot(
  context: WorkspaceCliContext,
  traceId: string | undefined,
  lifetime: AbortSignal
) {
  const {
    origin,
    services: { taskService },
    tools,
  } = context;
  if (origin.kind !== "workspace" || !traceId) return false;
  const foreground = tools.foregroundLifetime(origin.workspaceId, traceId);
  if (!foreground || foreground.aborted || lifetime.aborted) return false;
  const end = AbortSignal.any([lifetime, foreground]);
  end.addEventListener("abort", taskService.startForegroundAwait(origin.workspaceId), {
    once: true,
  });
  taskService.scheduleMaybeStartQueuedTasks();
  return true;
}

async function* follow(
  context: WorkspaceCliContext,
  input: { requestId: string; traceId?: string },
  signal?: AbortSignal
): AsyncGenerator<CliReceipt> {
  const wait = new AbortController();
  const lifetime = AbortSignal.any([
    wait.signal,
    context.accessSignal,
    ...(signal ? [signal] : []),
  ]);
  let waiting = false;
  const { origin, services } = context;
  // Only the caller's own wait has a trace: an observer must not take the source's wake.
  using wakeHold =
    origin.kind === "workspace" && input.traceId
      ? services.taskService.cliRunWakes.hold(origin.workspaceId, input.requestId)
      : undefined;
  try {
    for await (const receipt of context.receipts.follow(input.requestId, lifetime)) {
      context.assertActive();
      // A passive observer (including logs -f) must not free a scheduler slot.
      // A real foreground bash waiting for another workspace otherwise deadlocks at parallelism 1.
      if (
        !waiting &&
        !isCliOutcome(receipt) &&
        lendForegroundSlot(context, input.traceId, lifetime)
      ) {
        waiting = true;
      }
      // Before the yield: a client that has its answer can close the stream without another read.
      if (isCliOutcome(receipt)) await wakeHold?.delivered();
      yield receipt;
    }
  } finally {
    wait.abort();
  }
}

async function* logs(
  context: WorkspaceCliContext,
  input: { workspaceId: string; follow?: boolean; after?: number },
  signal?: AbortSignal
) {
  activeTarget(context, input.workspaceId);
  const session = context.services.workspaceService.getOrCreateSession(input.workspaceId);
  const lifetime = signal ? AbortSignal.any([signal, context.accessSignal]) : context.accessSignal;
  let relay: ReturnType<typeof createReplayBufferedStreamMessageRelay>;
  const events = subscriptionIterable<OnChatEvent>({
    signal: lifetime,
    progressiveInitialize: true,
    subscribe: (emit) => {
      relay = createReplayBufferedStreamMessageRelay(emit.push);
      const detach = session.onChatEvent(({ message }) => relay.handleSessionMessage(message));
      const stopWatching = context.services.config.onConfigChanged(() => {
        if (!findActiveTarget(context, input.workspaceId)) emit.end();
      });
      return () => {
        stopWatching();
        detach();
      };
    },
    initialize: async () => {
      await session.replayHistory(
        ({ message }) => relay.handleReplayMessage(message),
        undefined,
        relay.finishReplay
      );
      relay.finishReplay();
    },
  });
  let cursor = input.after ?? -1;
  let active: { messageId: string; historySequence: number } | undefined;
  for await (const event of events) {
    context.assertActive();
    if (event.type === "caught-up") {
      if (event.historyReplayStatus !== "complete")
        throw new ORPCError("BAD_REQUEST", { message: "Workspace history replay failed" });
      if (!input.follow) return;
    }
    if (event.type === "stream-start") {
      active = event;
      continue;
    }
    if (event.type !== "message" && event.type !== "stream-end") continue;
    const sequence =
      event.metadata?.historySequence ??
      (event.type === "stream-end" && active?.messageId === event.messageId
        ? active.historySequence
        : undefined);
    if (sequence == null || sequence <= cursor) continue;
    // Peer payloads are stored as assistant rows for provider safety. Display only validated
    // deliveries as workspace input; an assistant quoting an envelope is still the assistant.
    const peer = event.type === "message" ? getAuthenticAgentPeerPayload(event) : null;
    if (peer) {
      cursor = sequence;
      yield {
        sequence,
        role: "workspace",
        fromWorkspaceId: peer.meta.fromWorkspaceId,
        text: peer.envelope.message,
      };
      continue;
    }
    const text = event.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    // Replay can include an empty assistant placeholder with the final answer's sequence.
    if (!text) continue;
    cursor = sequence;
    yield { sequence, text, role: event.type === "message" ? event.role : "assistant" };
  }
}

const cli = os.$context<WorkspaceCliContext>();
const ok = z.object({ ok: z.literal(true) });
export const workspaceCliRouter = cli.use(inFlightProcedureMiddleware).router({
  tool: workspaceToolProcedure,
  list: cli
    .input(
      z.strictObject({
        activeOnly: z.boolean().optional(),
        scope: z.enum(["active", "archived", "all"]).optional(),
      })
    )
    .output(z.array(CliWorkspaceSchema))
    .handler(async ({ context, input }) => {
      const { workspaceService } = context.services;
      const scope = input.scope ?? "active";
      const [rows, activity] = await Promise.all([
        workspaceService.list(scope),
        scope === "archived" ? null : workspaceService.getActivityList(),
      ]);
      context.assertActive();
      return rows.flatMap((row) => {
        const status = isWorkspaceArchived(row.archivedAt, row.unarchivedAt)
          ? "archived"
          : context.services.taskService.cliSlots.isCliQueued(row.id)
            ? "queued"
            : isWorkspaceActivityBusy(activity?.[row.id])
              ? "running"
              : (row.taskStatus ?? "idle");
        if (
          input.activeOnly &&
          !["running", "starting", "queued", "awaiting_report"].includes(status)
        )
          return [];
        return [
          {
            workspaceId: row.id,
            name: row.name,
            title: row.title,
            projectPath: row.projectPath,
            parentId: row.sourceWorkspaceId ?? row.creatorWorkspaceId ?? row.parentWorkspaceId,
            status,
          },
        ];
      });
    }),
  run: cli
    .input(CliRunCallSchema)
    .output(CliReceiptSchema)
    .handler(({ context, input }) => submitRun(context, input)),
  send: cli
    .input(CliSendSchema.extend({ traceId: z.string().optional() }))
    .output(CliReceiptSchema)
    .handler(({ context, input: { traceId: _traceId, ...input } }) => {
      const { services, origin, receipts, assertActive } = context;
      return receipts.submit(
        { kind: "send", input },
        origin,
        async (callbacks) => {
          activeTarget(context, input.workspaceId);
          const state = await sendCliMessage(services, input, origin, callbacks);
          return { state, workspaceId: input.workspaceId };
        },
        assertActive
      );
    }),
  status: cli
    .input(CliStatusSchema)
    .output(CliReceiptSchema)
    .handler(async ({ context, input }) => {
      const result = await context.receipts.status(input.requestId);
      context.assertActive();
      return result;
    }),
  runRequest: cli
    .input(CliTargetSchema)
    .output(CliStatusSchema)
    .handler(async ({ context, input }) => {
      const result = await context.receipts.runRequest(input.workspaceId);
      context.assertActive();
      return result;
    }),
  follow: cli
    .input(CliStatusSchema.extend({ traceId: z.string().optional() }))
    .output(eventIterator(CliReceiptSchema))
    .handler(({ context, input, signal }) => follow(context, input, signal)),
  logs: cli
    .input(
      CliTargetSchema.extend({ follow: z.boolean().optional(), after: z.number().int().optional() })
    )
    .output(eventIterator(CliLogEntrySchema))
    .handler(({ context, input, signal }) => logs(context, input, signal)),
  stop: cli
    .input(CliTargetSchema)
    .output(ok)
    .handler(async ({ context, input }) => {
      const row = activeTarget(context, input.workspaceId);
      const { taskService, workspaceService } = context.services;
      const result = row.parentWorkspaceId
        ? await taskService.stopDescendantAgentTask(row.parentWorkspaceId, input.workspaceId)
        : await workspaceService.interruptStream(input.workspaceId, {
            disableAutoRetry: true,
            retireBashMonitorAttention: true,
          });
      if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
      return { ok: true as const };
    }),
  archive: cli
    .input(CliTargetSchema)
    .output(ok)
    .handler(async ({ context, input }) => {
      activeTarget(context, input.workspaceId);
      await requireLifecycleAccess(context, input.workspaceId);
      // A shell (including an agent's) cannot confirm losing work on the user's behalf.
      const result = await context.services.workspaceService.archive(input.workspaceId, undefined, {
        singleWorkspaceOnly: true,
        refuseLiveUserActivity: true,
        forbidWorktreeCheckoutDeletion: true,
        forbidCoderWorkspaceDeletion: true,
        coderWorkspaceArchiveBehaviorOverride:
          context.origin.kind === "person" ? undefined : "keep",
      });
      if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
      if (result.data.kind !== "archived") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Archiving would lose untracked files. Review them in the Xum archive dialog.",
        });
      }
      return { ok: true as const };
    }),
  unarchive: cli
    .input(CliTargetSchema)
    .output(ok)
    .handler(async ({ context, input }) => {
      await requireLifecycleAccess(context, input.workspaceId);
      const result = await context.services.workspaceService.unarchive(input.workspaceId, {
        forbidCoderWorkspaceStart: context.origin.kind !== "person",
      });
      if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
      return { ok: true as const };
    }),
  remove: cli
    .input(CliTargetSchema.extend({ confirmed: z.literal(true) }))
    .output(ok)
    .handler(async ({ context, input }) => {
      const row = activeTarget(context, input.workspaceId);
      const { taskService, workspaceService } = context.services;
      if (!row.parentWorkspaceId && workspaceService.isBusyForMessage(input.workspaceId)) {
        await workspaceService
          .getOrCreateSession(input.workspaceId)
          .waitForTerminalCleanup(context.accessSignal);
      }
      // --yes confirms the named workspace, never unseen dirty files or descendants.
      const result = row.parentWorkspaceId
        ? await taskService.removeSubagentForUser(input.workspaceId, { summary: null, paths: [] })
        : await workspaceService.remove(input.workspaceId, false, {
            beforeRemove: () => {
              context.assertActive();
              if (workspaceService.isBusyForMessage(input.workspaceId))
                throw new ORPCError("BAD_REQUEST", {
                  message: "Stop the workspace before removing it.",
                });
              return Promise.resolve(true);
            },
          });
      if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
      return { ok: true as const };
    }),
});
export type WorkspaceCliRouter = typeof workspaceCliRouter;
