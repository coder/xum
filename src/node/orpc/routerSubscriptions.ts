import { isDeepStrictEqual } from "node:util";
import type { FlightRecorderStatus } from "@/common/orpc/schemas/perfFlightRecorder";
import type { ComputerUseStatus } from "@/common/orpc/schemas/computerUse";
import type {
  FrontendWorkspaceMetadataSchemaType,
  OnChatMode,
  UpdateStatus,
  WorkspaceActivitySnapshot,
  WorkspaceChatMessage,
  OnChatEvent,
  WorkspaceStatsSnapshot,
} from "@/common/orpc/types";
import type {
  MemoryChangeEventPayload,
  MemoryConsolidationStatusChangeEventPayload,
} from "@/common/orpc/schemas/memory";
import type { SshPromptEvent, SshPromptRequest } from "@/common/orpc/schemas/ssh";
import type { TimelineSubscriptionEvent } from "@/common/orpc/schemas/timeline";
import type { DevToolsEvent } from "@/common/types/devtools";
import type { ReviewStateEvent } from "@/common/orpc/schemas/reviewState";
import { ReviewStateService, type ReviewStateChange } from "@/node/services/reviewStateService";
import type { DraftEvent } from "@/common/orpc/schemas/drafts";
import { DRAFT_CHANGE_EVENT } from "@/node/services/draftService";
import { createCoalescedReader } from "@/common/utils/coalescedReader";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { ORPCError, ValidationError } from "@orpc/server";
import assert from "@/common/utils/assert";
import { WorkspaceChatMessageSchema } from "@/common/orpc/schemas";
import type { ORPCContext } from "./context";
import { getRpcPath } from "./inFlightProcedures";
import { wantsChatEvent, withChatDetail } from "./chatEventDetail";
import { recentReplay } from "./chatRecentSteps";
import { subscriptionIterable, type SubscriptionStreamOptions } from "./streamBridge";
import { createReplayBufferedStreamMessageRelay } from "@/node/services/replayBufferedStreamMessageRelay";
import { maybeRecordWorkspaceChat } from "@/node/services/sessionTapes/sessionTapeRecorder";
import { getSessionTapeReplay } from "@/node/services/sessionTapes/sessionTapeReplaySource";
import { TIMELINE_DEFAULT_PAGE_LIMIT } from "@/node/services/timelineService";
import type { LogEntry } from "@/node/services/logBuffer";
import { subscribeLogFeed } from "@/node/services/logBuffer";
import type { WatcherListItem } from "@/common/orpc/schemas/api";
import {
  resolveMemoryProjectIdentity,
  toVirtualPath,
  type MemoryChangeEvent,
} from "@/node/services/memoryService";

type LogSubscriptionEvent =
  | { type: "snapshot"; epoch: number; entries: LogEntry[] }
  | { type: "append"; epoch: number; entries: LogEntry[] }
  | { type: "reset"; epoch: number };

interface MetadataEvent {
  workspaceId: string;
  metadata: FrontendWorkspaceMetadataSchemaType | null;
}

interface MetadataSnapshotEvent {
  type: "snapshot";
  workspaces: FrontendWorkspaceMetadataSchemaType[];
}

interface WorkspaceChatSubscriptionInput {
  workspaceId: string;
  mode?: OnChatMode;
  legacyAutoRetryEnabled?: boolean;
  batchReplay?: boolean;
  replayWindow?: boolean;
}

type WorkspaceActivityEvent =
  | { type: "activity"; workspaceId: string; activity: WorkspaceActivitySnapshot | null }
  | { type: "usage-changed"; workspaceId: string }
  | { type: "heartbeat" };

type TerminalAttachMessage =
  | { type: "screenState"; data: string }
  | { type: "output"; data: string };

type TerminalActivitySnapshot = ReturnType<
  ORPCContext["terminalService"]["getAllWorkspaceActivity"]
>;

type TerminalActivityEvent =
  | {
      type: "update";
      workspaceId: string;
      activity: { activeCount: number; totalSessions: number };
    }
  | { type: "snapshot"; workspaces: TerminalActivitySnapshot }
  | { type: "heartbeat" };

const LOG_LEVEL_PRIORITY: Record<LogEntry["level"], number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

function runtimeSubscription<T>(context: ORPCContext, options: SubscriptionStreamOptions<T>) {
  // The path comes from inFlightProcedureMiddleware: direct callers have none and get no tap.
  // Partial test contexts can lack the recorder, hence the widened type.
  const path = getRpcPath(context);
  const recorder: ORPCContext["perfFlightRecorder"] | undefined = context.perfFlightRecorder;
  return subscriptionIterable({
    ...options,
    context: context["effect/context"],
    openTap:
      path !== undefined && recorder !== undefined
        ? () => recorder.openRpcSubscription(path)
        : undefined,
  });
}

function shouldIncludeLogEntry(
  entryLevel: LogEntry["level"],
  minLevel: LogEntry["level"]
): boolean {
  return (
    (LOG_LEVEL_PRIORITY[entryLevel] ?? LOG_LEVEL_PRIORITY.debug) <=
    (LOG_LEVEL_PRIORITY[minLevel] ?? LOG_LEVEL_PRIORITY.info)
  );
}

/** Ticks when an MCP Apps server of the workspace sends tools/list_changed. */
export function subscribeMcpAppEntrypointChanges(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<undefined> {
  return runtimeSubscription<undefined>(context, {
    signal,
    // A tick only asks for a re-list: one pending tick covers any number of changes.
    buffer: "latest",
    subscribe: (emit) =>
      context.mcpServerManager.onMcpAppCatalogChanged((changed) => {
        if (changed === workspaceId) emit.push(undefined);
      }),
  });
}

/** Ticks when the workspace's goal board or goal history is written. */
export function subscribeGoalBoardChanges(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<undefined> {
  return runtimeSubscription<undefined>(context, {
    signal,
    // A tick only asks for a re-read: one pending tick covers any number of changes.
    buffer: "latest",
    subscribe: (emit) =>
      context.workspaceGoalService.onBoardChanged((changed) => {
        if (changed === workspaceId) emit.push(undefined);
      }),
  });
}

export function subscribeConfigChanges(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<undefined> {
  return runtimeSubscription<undefined>(context, {
    signal,
    buffer: "latest",
    subscribe: (emit) => {
      const push = () => emit.push(undefined);
      const unsubscribeConfig = context.config.onConfigChanged(push);
      const unsubscribeExperiments = context.experimentsService.onChange(push);
      return () => {
        unsubscribeConfig();
        unsubscribeExperiments();
      };
    },
  });
}

export function subscribeDevTools(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<DevToolsEvent> {
  const service = context.devToolsService;
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => {
      const eventName = "update:" + workspaceId;
      service.on(eventName, emit.push);
      return () => service.off(eventName, emit.push);
    },
    initial: async () => ({ type: "snapshot" as const, runs: await service.getRuns(workspaceId) }),
  });
}

export function subscribeReviewState(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<ReviewStateEvent> {
  const service = context.reviewStateService;
  return runtimeSubscription<ReviewStateEvent>(context, {
    signal,
    // Every event carries the full snapshot, so only the newest unconsumed one matters.
    buffer: "latest",
    subscribe: (emit) => {
      const eventName = ReviewStateService.changeEventName(workspaceId);
      const listener = (change: ReviewStateChange) => emit.push({ type: "snapshot", ...change });
      service.on(eventName, listener);
      return () => service.off(eventName, listener);
    },
    initial: async () => ({
      type: "snapshot" as const,
      ...(await service.getSnapshotWithRevision(workspaceId)),
    }),
  });
}

export function subscribeDrafts(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<DraftEvent> {
  const service = context.draftService;
  return runtimeSubscription<DraftEvent>(context, {
    signal,
    // Keep every event: each one describes a different scope. Events fired while the snapshot
    // is computed are delivered after it; clients skip those at or below the snapshot revision.
    subscribe: (emit) => {
      const listener = (event: DraftEvent) => emit.push(event);
      service.on(DRAFT_CHANGE_EVENT, listener);
      return () => service.off(DRAFT_CHANGE_EVENT, listener);
    },
    initial: () => service.getSnapshotEvent(),
  });
}

export function subscribeProviderConfig(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<undefined> {
  return runtimeSubscription<undefined>(context, {
    signal,
    buffer: "latest",
    subscribe: (emit) => context.providerService.onConfigChanged(() => emit.push(undefined)),
  });
}

/**
 * The credential keys of recorded insufficient_scope prompts (#6739). Every key counts (a row
 * refreshes only on its own), so nothing coalesces. The keys that have a prompt at attach time
 * replay first: a prompt recorded between a row's status read and the attach is not lost.
 */
export function subscribeMcpInsufficientScope(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const oauth = context.mcpOauthService;
  return runtimeSubscription<string>(context, {
    signal,
    buffer: "all",
    subscribe: (emit) => oauth.onInsufficientScope((key) => emit.push(key)),
    initialize: (emit) => {
      for (const key of oauth.insufficientScopeKeys()) emit.push(key);
    },
  });
}

export function subscribePerfFlightRecorderStatus(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<FlightRecorderStatus> {
  const recorder = context.perfFlightRecorder;
  return runtimeSubscription(context, {
    signal,
    // Each event is the full status, so only the newest unconsumed one matters.
    buffer: "latest",
    subscribe: (emit) => recorder.onStatusChange(emit.push),
    initial: () => recorder.getStatus(),
  });
}

export function subscribeComputerUseStatus(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<ComputerUseStatus> {
  const service = context.computerUseService;
  return runtimeSubscription(context, {
    signal,
    // Each event is the full status, so only the newest unconsumed one matters.
    buffer: "latest",
    subscribe: (emit) => service.subscribe(emit.push),
    initial: () => service.getStatus(),
  });
}

export function subscribeLogs(
  context: ORPCContext,
  minLevel: LogEntry["level"],
  signal?: AbortSignal
): AsyncGenerator<LogSubscriptionEvent> {
  let snapshot: ReturnType<typeof subscribeLogFeed>["snapshot"];
  return runtimeSubscription<LogSubscriptionEvent>(context, {
    signal,
    subscribe: (emit) => {
      const subscription = subscribeLogFeed((event) => {
        if (event.type === "append") {
          if (shouldIncludeLogEntry(event.entry.level, minLevel)) {
            emit.push({ type: "append", epoch: event.epoch, entries: [event.entry] });
          }
          return;
        }
        emit.push({ type: "reset", epoch: event.epoch });
      }, minLevel);
      snapshot = subscription.snapshot;
      return subscription.unsubscribe;
    },
    initial: () => ({
      type: "snapshot" as const,
      epoch: snapshot.epoch,
      entries: snapshot.entries.filter((entry) => shouldIncludeLogEntry(entry.level, minLevel)),
    }),
  });
}

export function subscribeMemoryChanges(
  context: ORPCContext,
  workspaceId: string | null,
  signal?: AbortSignal,
  validate?: () => void
): AsyncGenerator<MemoryChangeEventPayload> {
  return (async function* () {
    validate?.();
    const metadata = workspaceId ? await context.workspaceService.getInfo(workspaceId) : null;
    const projectPath = metadata ? resolveMemoryProjectIdentity(metadata) : null;
    // Workspace-scope events carry the memory OWNER (task-tree root), which is
    // also the store this subscriber's workspace displays. Resolved per event
    // (memoized, cheap): the owner can change while the tab stays open — a
    // removed owner makes the child fall back to its own store.
    yield* runtimeSubscription(context, {
      signal,
      subscribe: (emit) => {
        const onChange = (event: MemoryChangeEvent) => {
          if (
            event.scope === "workspace" &&
            event.workspaceId !==
              (workspaceId
                ? context.memoryService.resolveWorkspaceMemoryOwnerId(workspaceId)
                : null)
          )
            return;
          if (event.scope === "project" && event.projectPath !== projectPath) return;
          // Session stores are private to the acting workspace, and every
          // workspace uses the same virtual session paths.
          if (event.scope === "session" && event.workspaceId !== workspaceId) return;
          emit.push(event);
        };
        const onStatusChange = (event: MemoryConsolidationStatusChangeEventPayload) =>
          emit.push(event);
        // Ownership changed for this workspace (its owner was removed; it
        // now reads its own store). No mutation event accompanies a removal,
        // so synthesize a root-addressed refresh for the file list and the
        // consolidation status, both of which described the old store.
        const onOwnersInvalidated = (workspaceIds: string[]) => {
          if (!workspaceId || !workspaceIds.includes(workspaceId)) return;
          emit.push({
            scope: "workspace",
            path: toVirtualPath("workspace", ""),
            actor: "user",
            workspaceId: context.memoryService.resolveWorkspaceMemoryOwnerId(workspaceId),
            projectPath: projectPath ?? "",
          });
          emit.push({ kind: "consolidation_status", workspaceId, projectPath: projectPath ?? "" });
        };
        context.memoryService.on("change", onChange);
        context.memoryService.on("ownersInvalidated", onOwnersInvalidated);
        context.memoryConsolidationService.on("statusChange", onStatusChange);
        return () => {
          context.memoryService.off("change", onChange);
          context.memoryService.off("ownersInvalidated", onOwnersInvalidated);
          context.memoryConsolidationService.off("statusChange", onStatusChange);
        };
      },
    });
  })();
}

export function subscribeTimeline(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<TimelineSubscriptionEvent> {
  const pendingEvents: TimelineSubscriptionEvent["events"] = [];
  let snapshotSequence: number | undefined;
  let pushEvent: ((event: TimelineSubscriptionEvent) => void) | undefined;
  return runtimeSubscription<TimelineSubscriptionEvent>(context, {
    signal,
    subscribe: (emit) => {
      pushEvent = emit.push;
      const onAppended = (event: {
        workspaceId: string;
        events: TimelineSubscriptionEvent["events"];
      }) => {
        if (event.workspaceId !== workspaceId) return;
        const sequence = snapshotSequence;
        if (sequence == null) {
          // Buffer until the snapshot boundary is known so reconnect cannot duplicate events.
          pendingEvents.push(...event.events);
          return;
        }
        const events = event.events.filter((item) => item.seq > sequence);
        if (events.length > 0) emit.push({ type: "appended", events });
      };
      context.timelineService.on("appended", onAppended);
      return () => context.timelineService.off("appended", onAppended);
    },
    initial: async () => {
      const maxSequence = await context.timelineService.getLastSequence(workspaceId);
      snapshotSequence = maxSequence;
      const snapshot = await context.timelineService.list(workspaceId, {
        cursor: maxSequence + 1,
        limit: TIMELINE_DEFAULT_PAGE_LIMIT,
      });
      const appended = pendingEvents.filter((event) => event.seq > maxSequence);
      if (appended.length > 0) pushEvent?.({ type: "appended", events: appended });
      pendingEvents.length = 0;
      return {
        type: "snapshot" as const,
        events: snapshot.events,
        nextCursor: snapshot.nextCursor,
        hasOlder: snapshot.hasOlder,
      };
    },
  });
}

/**
 * The output validation oRPC's `eventIterator(OnChatEventSchema)` applies to each yielded
 * onChat event, with the same transform (the schema's parse output is what goes on the wire) and
 * the same error, so disabling it on the procedure changes nothing observable (#4868).
 *
 * No onChat producer attaches oRPC event meta (`withEventMeta`). If one ever does, carry it over
 * with `getEventMeta` like oRPC's `wrapAsyncIteratorPreservingEventMeta`.
 */
function validateChatEvent(event: OnChatEvent): WorkspaceChatMessage {
  // Batch-free schema on purpose (#5102): a `message-batch` only ever comes from the replay, as
  // already-parsed rows in validatedReplayRows, so every event validated here is a single event.
  const result = WorkspaceChatMessageSchema["~standard"].validate(event);
  // The chat schema has no async refinements; a Promise here would silently skip validation.
  assert(!(result instanceof Promise), "WorkspaceChatMessageSchema validation must be synchronous");
  if (result.issues) {
    throw new ORPCError("ASYNC_ITERATOR_OBJECT_VALIDATION_FAILED", {
      message: "AsyncIteratorObject validation failed",
      cause: new ValidationError({
        issues: result.issues,
        message: "AsyncIteratorObject validation failed",
        invalidData: event,
      }),
    });
  }
  return result.value;
}

export function subscribeWorkspaceChat(
  context: ORPCContext,
  input: WorkspaceChatSubscriptionInput,
  signal?: AbortSignal,
  /**
   * Set by the onChat procedure, which disables oRPC output validation (#4868): yield the wire
   * schema's parse output, sending the replay's already-parsed rows (`wireMessage`) as-is and
   * validating every other event. Direct callers keep receiving the unvalidated events, as they
   * did when oRPC validated at the procedure boundary.
   */
  options?: { validateOutput?: boolean }
): AsyncGenerator<OnChatEvent> {
  // Perf harness (XUM_REPLAY_TAPES, desktop only): a mapped workspace is served from its tape
  // before any session access, so no agent, tool or provider code runs. Not recorded again.
  const tapeReplay = getSessionTapeReplay(input);
  if (tapeReplay) {
    return runtimeSubscription<OnChatEvent>(context, {
      signal,
      // Keeps the client's stall watchdog fed while a large tape loads and after playback.
      heartbeat: { value: { type: "heartbeat" as const } },
      progressiveInitialize: true,
      subscribe: () => () => undefined,
      initialize: (emit) => tapeReplay.play(emit.push, signal),
    });
  }
  const session = context.workspaceService.getOrCreateSession(input.workspaceId);
  if (typeof input.legacyAutoRetryEnabled === "boolean") {
    session.setLegacyAutoRetryEnabledHint(input.legacyAutoRetryEnabled);
  }
  let replayRelay: ReturnType<typeof createReplayBufferedStreamMessageRelay>;
  // Replay rows the session already parsed with the wire schema (#4868). A WeakSet rather than a
  // Set: `initialize` keeps replaying after a client disconnect, so entries must die with their
  // rows instead of accumulating until the replay finishes.
  const validatedReplayRows = new WeakSet<OnChatEvent>();
  // Subscribe before replay so the relay can buffer overlapping live deltas.
  const events = runtimeSubscription<OnChatEvent>(context, {
    signal,
    heartbeat: { value: { type: "heartbeat" as const } },
    // Replay rows are parsed once (#4868); every other event (live, stream replay, heartbeat,
    // caught-up, queue) is validated here instead of by oRPC.
    mapValue: options?.validateOutput
      ? (event) => (validatedReplayRows.has(event) ? event : validateChatEvent(event))
      : undefined,
    // Replay can take seconds on large epochs: stream rows as they are produced and keep the
    // client's stall watchdog fed with heartbeats meanwhile (#4506).
    progressiveInitialize: true,
    subscribe: (emit) => {
      replayRelay = createReplayBufferedStreamMessageRelay(emit.push);
      return session.onChatEvent(({ message }) => replayRelay.handleSessionMessage(message));
    },
    initialize: async () => {
      await session.replayHistory(
        ({ message, wireMessage }) => {
          if (options?.validateOutput && wireMessage) {
            validatedReplayRows.add(wireMessage);
            replayRelay.handleReplayMessage(wireMessage);
          } else {
            replayRelay.handleReplayMessage(message);
          }
        },
        input.mode,
        replayRelay.finishReplay,
        // Batches (#4868) only travel the self-validating path: there the listener above adds a
        // batch's `wireMessage` (parse output of every row) to validatedReplayRows, so mapValue
        // does not validate it again. Direct callers (no validateOutput) always get single rows.
        // The replay window (#4961) is gated the same way: only the renderer path opts in.
        {
          batchReplay: options?.validateOutput === true && input.batchReplay === true,
          replayWindow: options?.validateOutput === true && input.replayWindow === true,
        }
      );
      replayRelay.finishReplay();
      session.scheduleStartupRecovery();
    },
  });
  // Experiment `sessionTapes`: wraps the post-mapValue stream so tapes hold the wire values.
  // Returns `events` itself when the experiment is off or the subscription is not a full replay.
  return maybeRecordWorkspaceChat(
    context,
    {
      workspaceId: input.workspaceId,
      mode: input.mode,
      // The flags the replay above actually used (both are gated on validateOutput).
      batchReplay: options?.validateOutput === true && input.batchReplay === true,
      replayWindow: options?.validateOutput === true && input.replayWindow === true,
      validateOutput: options?.validateOutput === true,
    },
    events
  );
}

/** Replays read at once: each parses a chat's active history. */
const WAITS_CONCURRENCY = 4;

type ChatWaitsEvent =
  | { type: "replay"; workspaceId: string; events: OnChatEvent[]; recentSteps?: true }
  | { type: "heartbeat" };

/** `workspace.readWaits`: see its schema. */
export function subscribeChatWaits(
  context: ORPCContext,
  input: { workspaceIds: readonly string[]; recentSteps?: boolean },
  signal?: AbortSignal
): AsyncGenerator<ChatWaitsEvent> {
  const isRecent = input.recentSteps === true;
  const detail = isRecent ? "trimmed" : "waits";
  const read = async (workspaceId: string): Promise<OnChatEvent[]> => {
    const events: OnChatEvent[] = [];
    const session = context.workspaceService.getOrCreateSession(workspaceId);
    await session.replayHistory(({ message, wireMessage }) => {
      const event = wireMessage ?? message;
      if (wantsChatEvent(event, detail)) events.push(withChatDetail(event, detail));
    });
    return isRecent ? recentReplay(events) : events;
  };
  return runtimeSubscription<ChatWaitsEvent>(context, {
    signal,
    heartbeat: { value: { type: "heartbeat" } },
    progressiveInitialize: true,
    subscribe: () => () => undefined,
    initialize: async (emit) => {
      // A client's list can be older than the config: a session must not be made for a chat that
      // is gone.
      const pending = [...new Set(input.workspaceIds)].filter((id) =>
        context.config.findWorkspace(id)
      );
      const work = async () => {
        for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
          if (signal?.aborted) return;
          try {
            const events = await read(id);
            const flags = isRecent ? { recentSteps: true as const } : {};
            emit.push({ type: "replay", workspaceId: id, events, ...flags });
          } catch (error) {
            // The client counts a chat without an answer as not read, and asks again later.
            log.warn("readWaits: could not replay a chat", {
              workspaceId: id,
              error: getErrorMessage(error),
            });
          }
        }
      };
      await Promise.all(Array.from({ length: WAITS_CONCURRENCY }, work));
      emit.end();
    },
  });
}

export function subscribeMetadata(
  context: ORPCContext,
  archived: boolean,
  signal?: AbortSignal
): AsyncGenerator<MetadataEvent | MetadataSnapshotEvent> {
  return runtimeSubscription<MetadataEvent | MetadataSnapshotEvent>(context, {
    signal,
    subscribe: (emit) => {
      context.workspaceService.on("metadata", emit.push);
      return () => context.workspaceService.off("metadata", emit.push);
    },
    initial: async () => ({
      type: "snapshot",
      workspaces: await context.workspaceService.listByArchivedStatus(archived),
    }),
  });
}

export function subscribeWorkspaceActivity(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<WorkspaceActivityEvent> {
  return runtimeSubscription<WorkspaceActivityEvent>(context, {
    signal,
    heartbeat: { value: { type: "heartbeat" } },
    subscribe: (emit) => {
      const onActivity = (event: {
        workspaceId: string;
        activity: WorkspaceActivitySnapshot | null;
      }) => emit.push({ type: "activity", ...event });
      const onUsageChanged = (event: { workspaceId: string }) =>
        emit.push({ type: "usage-changed", ...event });
      context.workspaceService.on("activity", onActivity);
      context.workspaceService.on("usage-changed", onUsageChanged);
      return () => {
        context.workspaceService.off("activity", onActivity);
        context.workspaceService.off("usage-changed", onUsageChanged);
      };
    },
  });
}

export function subscribeWatchers(context: ORPCContext, workspaceId: string, signal?: AbortSignal) {
  const watchers = context.workspaceService.durableWatchers;
  const service = context.workspaceService;
  let reader: ReturnType<typeof createCoalescedReader> | undefined;
  return runtimeSubscription<{ watchers: WatcherListItem[] }>(context, {
    signal,
    buffer: "latest",
    subscribe: (emit) => {
      let previous: WatcherListItem[] | undefined;
      reader = createCoalescedReader({
        read: async () => {
          const current = await watchers.list(workspaceId);
          if (isDeepStrictEqual(previous, current)) return;
          previous = current;
          emit.push({ watchers: current });
        },
        retryDelayMs: 1_000,
      });
      const onChange = (changedWorkspaceId: string) => {
        if (changedWorkspaceId === workspaceId) reader?.trigger();
      };
      const unsubscribe = watchers.onChange(onChange);
      service.onBackgroundBashChange(onChange);
      return () => {
        reader?.stop();
        unsubscribe();
        service.offBackgroundBashChange(onChange);
      };
    },
    initialize: () => reader?.trigger(),
  });
}

export function subscribeBackgroundBashes(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
) {
  const service = context.workspaceService;
  const getState = async () => ({
    processes: await service.listBackgroundProcesses(workspaceId),
    foregroundToolCallIds: service.getForegroundToolCallIds(workspaceId),
  });
  const bootstrap = { delivered: false, error: null as Error | null };
  let reader: ReturnType<typeof createCoalescedReader> | undefined;
  // Full snapshots coalesce ("latest") because replaying stale intermediate
  // state only grows memory.
  return runtimeSubscription<Awaited<ReturnType<typeof getState>>>(context, {
    signal,
    buffer: "latest",
    subscribe: (emit) => {
      reader = createCoalescedReader({
        read: async () => {
          try {
            emit.push(await getState());
            bootstrap.delivered = true;
          } catch (error) {
            if (!bootstrap.delivered) {
              bootstrap.error = error instanceof Error ? error : new Error(getErrorMessage(error));
              emit.end();
              return;
            }
            throw error;
          }
        },
        retryDelayMs: 1_000,
      });
      const onChange = (changedWorkspaceId: string) => {
        if (changedWorkspaceId === workspaceId) reader?.trigger();
      };
      service.onBackgroundBashChange(onChange);
      return () => {
        reader?.stop();
        service.offBackgroundBashChange(onChange);
      };
    },
    // subscribe runs before initialize, so the reader is always set here.
    initialize: () => reader?.trigger(),
    onEnd: () => {
      if (bootstrap.error != null) throw bootstrap.error;
    },
  });
}

export function subscribeWorkspaceStats(
  context: ORPCContext,
  workspaceId: string,
  signal?: AbortSignal
): AsyncGenerator<WorkspaceStatsSnapshot> {
  const throttleMs = 100;
  let lastPushedAtMs = 0;
  let inFlight = true;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSnapshot = false;
  let closed = false;
  // Assigned in subscribe, which runs before any onChange event or initialize.
  let push: (snapshot: WorkspaceStatsSnapshot) => void = () => undefined;
  // Snapshot reads are serialized and throttled so token deltas cannot build a backlog.
  const pushSnapshot = async () => {
    if (closed || inFlight || !pendingSnapshot) return;
    pendingSnapshot = false;
    inFlight = true;
    try {
      const snapshot = await context.sessionTimingService.getSnapshot(workspaceId);
      if (closed) return;
      lastPushedAtMs = snapshot.generatedAt;
      push(snapshot);
    } finally {
      inFlight = false;
      if (!closed && pendingSnapshot) scheduleSnapshot();
    }
  };
  const runPushSnapshot = () => {
    void pushSnapshot().catch(() => undefined);
  };
  const scheduleSnapshot = () => {
    pendingSnapshot = true;
    if (closed || inFlight || pendingTimer) return;
    const remaining = throttleMs - (Date.now() - lastPushedAtMs);
    if (remaining <= 0) {
      runPushSnapshot();
      return;
    }
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined;
      runPushSnapshot();
    }, remaining);
    pendingTimer.unref?.();
  };
  return runtimeSubscription<WorkspaceStatsSnapshot>(context, {
    signal,
    buffer: "latest",
    subscribe: (emit) => {
      push = emit.push;
      const onChange = (changedWorkspaceId: string) => {
        if (changedWorkspaceId === workspaceId) scheduleSnapshot();
      };
      context.sessionTimingService.addSubscriber(workspaceId);
      context.sessionTimingService.onStatsChange(onChange);
      return () => {
        closed = true;
        if (pendingTimer) clearTimeout(pendingTimer);
        context.sessionTimingService.offStatsChange(onChange);
        context.sessionTimingService.removeSubscriber(workspaceId);
      };
    },
    initialize: async (emit) => {
      try {
        const initial = await context.sessionTimingService.getSnapshot(workspaceId);
        lastPushedAtMs = initial.generatedAt;
        emit.push(initial);
      } finally {
        inFlight = false;
        if (!closed && pendingSnapshot) scheduleSnapshot();
      }
    },
  });
}

export function subscribeTerminalOutput(
  context: ORPCContext,
  sessionId: string,
  signal?: AbortSignal
): AsyncGenerator<string> {
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => context.terminalService.onOutput(sessionId, emit.push),
  });
}

export function attachTerminal(
  context: ORPCContext,
  sessionId: string,
  signal?: AbortSignal,
  popout = false
): AsyncGenerator<TerminalAttachMessage> {
  // Output subscribes before screen capture so attach cannot lose bytes in the handshake.
  return runtimeSubscription<TerminalAttachMessage>(context, {
    signal,
    subscribe: (emit) => {
      const unsubscribe = context.terminalService.onOutput(sessionId, (data) =>
        emit.push({ type: "output", data })
      );
      // The stream's end (window closed, crashed, reloaded or disconnected) releases the mark.
      const releasePopout = popout ? context.terminalService.markPopoutAttached(sessionId) : null;
      return () => {
        releasePopout?.();
        unsubscribe();
      };
    },
    initial: () => ({
      type: "screenState" as const,
      data: context.terminalService.getScreenState(sessionId),
    }),
  });
}

export function subscribeTerminalExit(
  context: ORPCContext,
  sessionId: string,
  signal?: AbortSignal
): AsyncGenerator<number> {
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => context.terminalService.onExit(sessionId, emit.push),
    take: 1,
  });
}

export function subscribeTerminalActivity(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<TerminalActivityEvent> {
  return runtimeSubscription<TerminalActivityEvent>(context, {
    signal,
    heartbeat: { value: { type: "heartbeat" } },
    subscribe: (emit) =>
      context.terminalService.onActivityChange((workspaceId) =>
        emit.push({
          type: "update",
          workspaceId,
          activity: context.terminalService.getWorkspaceActivity(workspaceId),
        })
      ),
    initial: () => ({
      type: "snapshot",
      workspaces: context.terminalService.getAllWorkspaceActivity(),
    }),
  });
}

export function subscribeUpdateStatus(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<UpdateStatus> {
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => context.updateService.onStatus(emit.push),
  });
}

export function subscribeOpenSettings(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<undefined> {
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => context.menuEventService.onOpenSettings(() => emit.push(undefined)),
  });
}

export function subscribeSshPrompts(
  context: ORPCContext,
  signal?: AbortSignal
): AsyncGenerator<SshPromptEvent> {
  return runtimeSubscription(context, {
    signal,
    subscribe: (emit) => {
      const releaseResponder = context.sshPromptService.registerInteractiveResponder();
      // The service returns snapshot plus listeners atomically, preventing a request gap.
      const { snapshot, unsubscribe } = context.sshPromptService.subscribeRequests(
        (request: SshPromptRequest) => emit.push({ type: "request", ...request }),
        (requestId: string) => emit.push({ type: "removed", requestId })
      );
      for (const request of snapshot) emit.push({ type: "request", ...request });
      return () => {
        releaseResponder();
        unsubscribe();
      };
    },
  });
}
