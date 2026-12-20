import { eventIterator, ORPCError, os } from "@orpc/server";
import { z } from "zod";
import {
  CliLogEntrySchema,
  CliReceiptSchema,
  CliRunSchema,
  CliSendSchema,
  CliStatusSchema,
  CliTargetSchema,
  CliWorkspaceSchema,
  type CliOrigin,
  type CliReceipt,
  type CliRunInput,
} from "@/common/orpc/schemas/workspaceCli";
import type { OnChatEvent } from "@/common/orpc/types";
import { normalizeModelInput } from "@/common/utils/ai/normalizeModelInput";
import { getAuthenticAgentPeerPayload } from "@/common/utils/agentMessageEnvelope";
import { isWorkspaceActivityBusy } from "@/common/utils/workspaceActivity";
import { isWorkspaceArchived } from "@/common/utils/archive";
import { listAgentDefinitions } from "@/node/services/agentDefinitions/agentDefinitionsService";
import { detectDefaultTrunkBranch } from "@/node/git";
import { isProjectTrusted } from "@/node/utils/projectTrust";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import type { CliReceipts, CliServices } from "@/node/services/cliReceipts";
import { sendCliMessage } from "@/node/services/cliSend";
import { createCliTask, sendCliTaskMessage } from "@/node/services/cliTask";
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

function topLevelModel(input: CliRunInput) {
  if (input.model == null) return undefined;
  const { model } = normalizeModelInput(input.model);
  if (!model)
    throw new ORPCError("BAD_REQUEST", {
      message: 'Invalid model. Expected "provider:model-id" or a known alias.',
    });
  return model;
}

async function topLevelProject(services: CliServices, input: CliRunInput) {
  if (!input.dir || input.isolation != null)
    throw new ORPCError("BAD_REQUEST", {
      message: "Top-level runs require a project directory and cannot use --isolation",
    });
  if (!isProjectTrusted(services.config, input.dir))
    throw new ORPCError("FORBIDDEN", { message: "Choose a trusted Xum project with --dir." });
  if (input.agentId) {
    const agents = await listAgentDefinitions(services, { projectPath: input.dir });
    if (!agents.some((agent) => agent.id === input.agentId && agent.uiSelectable))
      throw new ORPCError("BAD_REQUEST", {
        message: "Choose an enabled, selectable workspace agent.",
      });
  }
  return input.dir;
}

async function createTopLevelWorkspace(context: WorkspaceCliContext, input: CliRunInput) {
  const { services, assertActive } = context;
  const dir = await topLevelProject(services, input);
  const project = services.config.loadConfigOrDefault().projects.get(dir);
  const trunk =
    input.runtime === "local"
      ? undefined
      : await detectDefaultTrunkBranch(project?.parentProjectPath ?? dir).catch(() => {
          throw new ORPCError("BAD_REQUEST", {
            message: "No usable Git branch. Choose a checked-out project or use --runtime local.",
          });
        });
  assertActive();
  const result = await services.workspaceService.create(
    dir,
    undefined,
    trunk,
    input.title,
    input.runtime === "local" ? { type: "local" } : undefined,
    undefined,
    undefined,
    undefined,
    { awaitMaterialization: true, defaultUnrelatedConsent: "none" }
  );
  if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
  return result.data.metadata.id;
}

async function submitRun(context: WorkspaceCliContext, input: CliRunInput) {
  const { services, origin, receipts, assertActive } = context;
  if (input.detach && !context.persistent)
    throw new ORPCError("BAD_REQUEST", { message: "Detached work requires a persistent server" });
  return receipts.submit(
    { kind: "run", input },
    origin,
    async (callbacks) => {
      if (input.parentId != null) {
        if (input.dir != null || input.runtime != null)
          throw new ORPCError("BAD_REQUEST", {
            message:
              "Child workspaces inherit their project. Use --isolation instead of --dir or --runtime.",
          });
        activeTarget(context, input.parentId);
        return createCliTask(services, { ...input, parentId: input.parentId }, origin, callbacks);
      }
      const model = topLevelModel(input);
      const workspaceId = await createTopLevelWorkspace(context, input);
      try {
        const state = await sendCliMessage(
          services,
          {
            workspaceId,
            requestId: input.requestId,
            message: input.message,
            initialSettings: { agentId: input.agentId, model, thinking: input.thinking },
          },
          origin,
          callbacks
        );
        return { workspaceId, state };
      } catch (error) {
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
}

// Only a live foreground bash can lend its task slot. The trace is not a part of the
// request identity: reconnecting, detaching or watching the receipt cannot change the work.
function lendForegroundSlot(
  context: WorkspaceCliContext,
  traceId: string | undefined,
  lifetime: AbortSignal
) {
  const { origin, services, tools } = context;
  if (origin.kind !== "workspace" || !traceId) return false;
  const foreground = tools.foregroundLifetime(origin.workspaceId, traceId);
  if (!foreground || foreground.aborted || lifetime.aborted) return false;
  const end = AbortSignal.any([lifetime, foreground]);
  end.addEventListener("abort", services.taskService.startForegroundAwait(origin.workspaceId), {
    once: true,
  });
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
  try {
    for await (const receipt of context.receipts.follow(input.requestId, lifetime)) {
      context.assertActive();
      // A passive observer (including logs -f) must not free a scheduler slot.
      // A real foreground bash waiting for a queued child otherwise deadlocks at parallelism 1.
      if (
        !waiting &&
        (receipt.state === "queued" || receipt.state === "running") &&
        lendForegroundSlot(context, input.traceId, lifetime)
      ) {
        waiting = true;
        await context.services.taskService.maybeStartQueuedTasks();
        context.assertActive();
      }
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
    .input(z.strictObject({ activeOnly: z.boolean().optional() }))
    .output(z.array(CliWorkspaceSchema))
    .handler(async ({ context, input }) => {
      const { workspaceService } = context.services;
      const [rows, activity] = await Promise.all([
        workspaceService.list("active"),
        workspaceService.getActivityList(),
      ]);
      context.assertActive();
      return rows.flatMap((row) => {
        const busy = isWorkspaceActivityBusy(activity?.[row.id]);
        const status = busy ? "running" : (row.taskStatus ?? "idle");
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
            parentId: row.parentWorkspaceId,
            status,
          },
        ];
      });
    }),
  run: cli
    .input(CliRunSchema)
    .output(CliReceiptSchema)
    .handler(({ context, input }) => submitRun(context, input)),
  send: cli
    .input(CliSendSchema.extend({ traceId: z.string().optional() }))
    .output(CliReceiptSchema)
    .handler(({ context, input: { traceId, ...input }, signal }) => {
      const { services, origin, receipts, assertActive } = context;
      return receipts.submit(
        { kind: "send", input },
        origin,
        async (callbacks) => {
          const target = activeTarget(context, input.workspaceId);
          // A reactivation claims a slot before returning its receipt, before follow can lend it.
          const admission = new AbortController();
          if (target.taskStatus === "reported" || target.taskStatus === "interrupted") {
            lendForegroundSlot(
              context,
              traceId,
              AbortSignal.any([admission.signal, context.accessSignal, ...(signal ? [signal] : [])])
            );
          }
          try {
            const state =
              (await sendCliTaskMessage(services, input, origin, callbacks)) ??
              (await sendCliMessage(services, input, origin, callbacks));
            return { state, workspaceId: input.workspaceId };
          } finally {
            admission.abort();
          }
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
  remove: cli
    .input(CliTargetSchema.extend({ confirmed: z.literal(true) }))
    .output(ok)
    .handler(async ({ context, input }) => {
      const row = activeTarget(context, input.workspaceId);
      const { taskService, workspaceService } = context.services;
      // --yes confirms the named workspace, never unseen dirty files or descendants.
      const result = row.parentWorkspaceId
        ? await taskService.removeSubagentForUser(input.workspaceId, { summary: null, paths: [] })
        : await workspaceService.remove(input.workspaceId);
      if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
      return { ok: true as const };
    }),
});
export type WorkspaceCliRouter = typeof workspaceCliRouter;
