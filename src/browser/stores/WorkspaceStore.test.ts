import { dismissChatError, peekChatError } from "@/browser/utils/chatErrorToasts";
import { EventEmitter } from "node:events";
import { getSessionCacheHealth } from "@/common/utils/tokens/cacheHealth";
// This integration regression drives the real server replay into the real renderer store.
// eslint-disable-next-line local/no-cross-boundary-imports -- test-only server fixture, never bundled into the renderer
import { createAgentSessionHarness } from "@/node/services/agentSession.testHarness";
// eslint-disable-next-line local/no-cross-boundary-imports -- test-only server fixture: real loadMore pages
import { createWorkspaceServiceForTest } from "@/node/services/workspaceService.testHarness";
// eslint-disable-next-line local/no-cross-boundary-imports -- exercise the actual IPC replay boundary in this store fixture
import { subscribeWorkspaceChat } from "@/node/orpc/routerSubscriptions";
import { markSessionTapeReplayEgressBlocked } from "@/common/utils/sessionTapes/sessionTapeReplay";
import type { ORPCContext } from "@/node/orpc/context";
import { getInterruptionContext } from "@/common/utils/messages/retryEligibility";
import type { TurnCoordinator, OperationId } from "@/node/services/turnCoordinator";
import { Ok } from "@/common/types/result";
import { GlobalWindow } from "happy-dom";
import { createORPCClient } from "@orpc/client";
import { RPCLink as MessagePortLink } from "@orpc/client/message-port";
import { eventIterator, os, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/message-port";
import { WorkspaceChatMessageSchema } from "@/common/orpc/schemas";
import {
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  afterAll,
  mock,
  spyOn,
  type Mock,
} from "bun:test";
import {
  createMuxMessage,
  type CompactionFollowUpRequest,
  type DisplayedMessage,
  type MuxMessage,
} from "@/common/types/message";
import { buildHistoryEditPrecondition } from "@/common/utils/history/editTruncation";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import type { StreamStartEvent, ToolCallStartEvent } from "@/common/types/stream";
import type {
  WorkspaceActivitySnapshot,
  OnChatEvent,
  WorkspaceChatMessage,
  WorkspaceStatsSnapshot,
} from "@/common/orpc/types";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { getAutoRetryKey, getStatusStateKey } from "@/common/constants/storage";
import type { TodoItem } from "@/common/types/tools";
import type { GoalSnapshot } from "@/common/types/goal";
import { buildStagedAttachmentNotice } from "@/browser/features/ChatInput/stagedAttachments";
import { getDraftStore } from "@/browser/stores/DraftStore";
import { revealTimelineTarget } from "@/browser/utils/timelineReveal";
import type {
  TimelineEvent,
  TimelinePage,
  TimelineSubscriptionEvent,
} from "@/common/orpc/schemas/timeline";
import type { APIClient } from "@/browser/contexts/API";
import { computeProvidersConfigFingerprint } from "@/common/utils/providers/configFingerprint";
import {
  areActivityGoalsEqual,
  findLastContextUsage,
  mergeTimelineEvents,
  resolveSidebarAgentStatus,
  sumSessionCostUsage,
  sumSessionTokens,
  WorkspaceStore,
  type TranscriptRefreshOutcome,
  type WorkspaceStoreOptions,
} from "./WorkspaceStore";
import {
  createControllableAsyncIterable,
  type ControllableAsyncIterable,
  type TestApiOverrides,
} from "@/browser/testUtils";
import * as RealToolCardsStore from "@/browser/features/Tools/Shared/toolCardsStore";
import { restoreModulesAfterSuite } from "../../../tests/ui/moduleMocks";
import {
  shouldNotifyOnResponseComplete,
  type ResponseCompleteEvent,
} from "@/browser/utils/messages/responseCompletionMetadata";

// Counts the store's tool-card requests (#6823) and records how many onChat calls preceded each.
// The real request still runs, so every other test sees the real store.
const realToolCardsStore = { ...RealToolCardsStore };
const onChatCallsAtToolCardRequest: number[] = [];
restoreModulesAfterSuite([["@/browser/features/Tools/Shared/toolCardsStore", realToolCardsStore]]);
void mock.module("@/browser/features/Tools/Shared/toolCardsStore", () => ({
  ...realToolCardsStore,
  requestToolCards: () => {
    onChatCallsAtToolCardRequest.push(mockOnChat.mock.calls.length);
    realToolCardsStore.requestToolCards();
  },
}));

interface LoadMoreResponse {
  messages: WorkspaceChatMessage[];
  nextCursor: { beforeHistorySequence: number; beforeMessageId?: string | null } | null;
  hasOlder: boolean;
  notPageable?: boolean;
}

// Mock client
// eslint-disable-next-line require-yield
async function* idleOnChat(
  _input?: { workspaceId: string; mode?: unknown },
  options?: { signal?: AbortSignal }
): AsyncGenerator<OnChatEvent, void, unknown> {
  // Keep the iterator open until the store aborts it (prevents retry-loop noise in tests).
  await waitForAbortSignal(options?.signal);
}
const mockOnChat = mock(idleOnChat);

const noSessionUsage = (_input: { workspaceId: string }) => Promise.resolve<unknown>(undefined);
const mockGetSessionUsage = mock(noSessionUsage);
const noSubagentUsage = (_input: { workspaceId: string }, _options?: { signal?: AbortSignal }) =>
  Promise.resolve<unknown>({ children: {} });
const mockGetSubagentUsage = mock(noSubagentUsage);
const mockHistoryLoadMore = mock(
  (_input?: {
    workspaceId: string;
    cursor?: { beforeHistorySequence: number; beforeMessageId?: string | null } | null;
    windowed?: boolean;
  }): Promise<LoadMoreResponse> =>
    Promise.resolve({
      messages: [],
      nextCursor: null,
      hasOlder: false,
    })
);
const mockActivityList = mock(() =>
  Promise.resolve<Record<string, WorkspaceActivitySnapshot> | null>({})
);

type WorkspaceActivityEvent =
  | {
      type: "activity";
      workspaceId: string;
      activity: WorkspaceActivitySnapshot | null;
    }
  | {
      type: "usage-changed";
      workspaceId: string;
    }
  | {
      type: "heartbeat";
    };

// eslint-disable-next-line require-yield
async function* idleActivitySubscription(
  _input?: void,
  options?: { signal?: AbortSignal }
): AsyncGenerator<WorkspaceActivityEvent, void, unknown> {
  await waitForAbortSignal(options?.signal);
}

const mockActivitySubscribe = mock(idleActivitySubscription);

type TerminalActivityEvent =
  | {
      type: "snapshot";
      workspaces: Record<string, { activeCount: number; totalSessions: number }>;
    }
  | {
      type: "update";
      workspaceId: string;
      activity: { activeCount: number; totalSessions: number };
    }
  | {
      type: "heartbeat";
    };

// eslint-disable-next-line require-yield
const mockTerminalActivitySubscribe = mock(async function* (
  _input?: void,
  options?: { signal?: AbortSignal }
): AsyncGenerator<TerminalActivityEvent, void, unknown> {
  await waitForAbortSignal(options?.signal);
});

let providerConfigChanges = createControllableAsyncIterable<void>();
const mockGetProvidersConfig = mock(() => Promise.resolve({}));
const mockResumeStream = mock(() => Promise.resolve({ success: true, data: { started: true } }));
const mockSendMessage = mock(() => Promise.resolve({ success: true, data: undefined }));
const mockOnProvidersConfigChanged = mock((_input?: void, options?: { signal?: AbortSignal }) => {
  const subscription = providerConfigChanges;
  options?.signal?.addEventListener("abort", () => subscription.close(), { once: true });
  return Promise.resolve(subscription.iterable);
});

const mockClient = {
  workspace: {
    onChat: mockOnChat,
    getSessionUsage: mockGetSessionUsage,
    getSubagentUsage: mockGetSubagentUsage,
    history: {
      loadMore: mockHistoryLoadMore,
    },
    activity: {
      list: mockActivityList,
      subscribe: mockActivitySubscribe,
    },
    resumeStream: mockResumeStream,
    sendMessage: mockSendMessage,
  },
  terminal: {
    activity: {
      subscribe: mockTerminalActivitySubscribe,
    },
  },
  providers: {
    getConfig: mockGetProvidersConfig,
    onConfigChanged: mockOnProvidersConfigChanged,
  },
};

const localStorageBacking = new Map<string, string>();
const mockLocalStorage: Storage = {
  get length() {
    return localStorageBacking.size;
  },
  clear() {
    localStorageBacking.clear();
  },
  getItem(key: string) {
    return localStorageBacking.get(key) ?? null;
  },
  key(index: number) {
    return Array.from(localStorageBacking.keys())[index] ?? null;
  },
  removeItem(key: string) {
    localStorageBacking.delete(key);
  },
  setItem(key: string, value: string) {
    localStorageBacking.set(key, value);
  },
};

type WorkspaceStoreTestWindow = Omit<Window & typeof globalThis, "api"> & {
  api: {
    workspace: {
      onChat: (_workspaceId: unknown, _callback: unknown) => () => void;
    };
  };
};

const originalWindow = global.window;

const mockWindow = new GlobalWindow() as unknown as WorkspaceStoreTestWindow;
Object.defineProperty(mockWindow, "localStorage", {
  configurable: true,
  value: mockLocalStorage,
});
mockWindow.api = {
  workspace: {
    onChat: mock((_workspaceId, _callback) => {
      return () => {
        // cleanup
      };
    }),
  },
};
mockWindow.dispatchEvent = mock();

global.window = mockWindow as Window & typeof globalThis;

afterAll(() => {
  global.window = originalWindow;
});

// Mock queueMicrotask synchronously for this suite only. Bun runs every unit
// file in one process, so the native asynchronous scheduler must be restored
// afterwards: later suites (e.g. the MCP icon batching cache) rely on
// queueMicrotask running after the current call returns.
const originalQueueMicrotask = global.queueMicrotask;
global.queueMicrotask = (fn) => fn();
afterAll(() => {
  global.queueMicrotask = originalQueueMicrotask;
});

/** Build a FrontendWorkspaceMetadata fixture with sensible test defaults. */
function makeWorkspaceMetadata(
  workspaceId: string,
  options: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return {
    id: workspaceId,
    name: options.name ?? `test-branch-${workspaceId}`,
    projectName: options.projectName ?? "test-project",
    projectPath: options.projectPath ?? "/path/to/project",
    namedWorkspacePath: options.namedWorkspacePath ?? "/path/to/workspace",
    createdAt: options.createdAt ?? new Date().toISOString(),
    runtimeConfig: options.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
    ...(options.parentWorkspaceId ? { parentWorkspaceId: options.parentWorkspaceId } : {}),
  };
}

const TEST_WORKSPACE_OPTIONS: Partial<FrontendWorkspaceMetadata> = {
  name: "test-workspace",
  projectPath: "/test/project",
  namedWorkspacePath: "/test/project/test-workspace",
};

// Helper to create and add a workspace
function createAndAddWorkspace(
  store: WorkspaceStore,
  workspaceId: string,
  options: Partial<FrontendWorkspaceMetadata> = {},
  activate = true
): FrontendWorkspaceMetadata {
  const metadata = makeWorkspaceMetadata(workspaceId, options);
  if (activate) {
    store.setActiveWorkspaceId(workspaceId);
  }
  store.addWorkspace(metadata);
  return metadata;
}

function createHistoryMessageEvent(id: string, historySequence: number): WorkspaceChatMessage {
  return {
    type: "message",
    id,
    role: "user",
    parts: [{ type: "text", text: `message-${historySequence}` }],
    metadata: { historySequence, timestamp: historySequence },
  };
}

function createUserMessageEvent(
  id: string,
  text: string,
  historySequence: number,
  timestamp: number,
  requestedModel?: string
): WorkspaceChatMessage {
  return {
    type: "message",
    id,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: {
      historySequence,
      timestamp,
      ...(requestedModel
        ? {
            muxMetadata: {
              type: "normal",
              requestedModel,
            },
          }
        : {}),
    },
  };
}

async function waitForAbortSignal(signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    if (!signal) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (condition()) {
      return true;
    }
    await tick(10);
  }
  return false;
}

/**
 * Sleep helper used to flush microtasks/timers between synchronous test steps.
 * Equivalent to `await new Promise(r => setTimeout(r, ms))` but easier to grep.
 */
function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wrap {@link mockOnChat} with the recurring "ignore other workspaces" guard:
 * the mock yields the provided events for `targetWorkspaceId` only and stays
 * open until the abort signal fires. The body may be a sync or async generator —
 * sync generators are forwarded via `yield*` from the outer async generator.
 */
function mockChatStreamFor(
  targetWorkspaceId: string,
  body: (
    signal: AbortSignal | undefined
  ) => AsyncIterable<WorkspaceChatMessage> | Iterable<WorkspaceChatMessage>
): void {
  mockOnChat.mockImplementation(async function* (
    input?: { workspaceId: string; mode?: unknown },
    options?: { signal?: AbortSignal }
  ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
    if (input?.workspaceId !== targetWorkspaceId) {
      await waitForAbortSignal(options?.signal);
      return;
    }

    yield* body(options?.signal);
    await waitForAbortSignal(options?.signal);
  });
}

type ChatStep = WorkspaceChatMessage | Promise<void> | (() => void | Promise<void>);

type ChatEvent<T extends WorkspaceChatMessage["type"]> = Extract<WorkspaceChatMessage, { type: T }>;

async function runChatStep(step: ChatStep): Promise<WorkspaceChatMessage | undefined> {
  if (typeof step === "function") {
    await step();
    return undefined;
  }
  if (step instanceof Promise) {
    await step;
    return undefined;
  }
  return step;
}

function mockChatScript(steps: ChatStep[], options: { keepOpen?: boolean } = {}): void {
  mockOnChat.mockImplementation(async function* (
    _input?: { workspaceId: string; mode?: unknown },
    signalOptions?: { signal?: AbortSignal }
  ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
    for (const step of steps) {
      const event = await runChatStep(step);
      if (event) {
        yield event;
      }
    }
    if (options.keepOpen ?? false) {
      await waitForAbortSignal(signalOptions?.signal);
    }
  });
}

function mockChatReconnectScript(
  getSteps: (subscriptionCount: number, signal: AbortSignal | undefined) => ChatStep[]
): () => number {
  let subscriptionCount = 0;
  mockOnChat.mockImplementation(async function* (
    _input?: { workspaceId: string; mode?: unknown },
    options?: { signal?: AbortSignal }
  ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
    subscriptionCount += 1;
    for (const step of getSteps(subscriptionCount, options?.signal)) {
      const event = await runChatStep(step);
      if (event) {
        yield event;
      }
    }
  });
  return () => subscriptionCount;
}

const caughtUpEvent = (overrides: Partial<ChatEvent<"caught-up">> = {}): WorkspaceChatMessage => ({
  type: "caught-up",
  historyReplayStatus: "complete",
  ...overrides,
});

const sinceCaughtUpEvent = (
  historySequence = 1,
  messageId = `history-${historySequence}`,
  stream?: { messageId: string; lastTimestamp: number }
): WorkspaceChatMessage =>
  caughtUpEvent({
    replay: "since",
    cursor: { history: { messageId, historySequence }, ...(stream ? { stream } : {}) },
  });

// Full replay caught-up carrying a server cursor, as the real server issues on every
// non-empty replay. The client reuses this cursor verbatim, making the next
// subscription a legitimate since request.
const fullCaughtUpEvent = (
  historySequence = 1,
  messageId = `history-${historySequence}`,
  stream?: { messageId: string; lastTimestamp: number }
): WorkspaceChatMessage =>
  caughtUpEvent({
    replay: "full",
    cursor: { history: { messageId, historySequence }, ...(stream ? { stream } : {}) },
  });

const streamEndEvent = (
  workspaceId: string,
  messageId: string,
  overrides: Partial<ChatEvent<"stream-end">> = {}
): WorkspaceChatMessage => ({
  type: "stream-end",
  workspaceId,
  messageId,
  metadata: { model: TEST_MODEL, historySequence: 1, timestamp: 1_001 },
  parts: [],
  ...overrides,
});

const bashOutputEvent = (
  workspaceId: string,
  toolCallId: string,
  text: string,
  overrides: Partial<ChatEvent<"bash-output">> = {}
): WorkspaceChatMessage => ({
  type: "bash-output",
  workspaceId,
  toolCallId,
  text,
  isError: false,
  timestamp: 1,
  ...overrides,
});

const sandboxApprovalEvent = (
  workspaceId: string,
  toolCallId: string,
  pending: boolean,
  timestamp: number
): WorkspaceChatMessage => ({
  type: "bash-sandbox-approval",
  workspaceId,
  toolCallId,
  script: `script of ${toolCallId}`,
  reason: `reason for ${toolCallId}`,
  pending,
  timestamp,
});

const toolCallEndEvent = (
  workspaceId: string,
  toolCallId: string,
  toolName: string,
  result: unknown,
  overrides: Partial<ChatEvent<"tool-call-end">> = {}
): WorkspaceChatMessage => ({
  type: "tool-call-end",
  workspaceId,
  messageId: `m-${toolCallId}`,
  toolCallId,
  toolName,
  result,
  timestamp: 1,
  ...overrides,
});

function createWorkflowRunRecord(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    id: "wfr_live",
    workspaceId: "workspace-1",
    workflow: {
      name: "deep-research",
      description: "Deep research",
      scope: "built-in",
      executable: true,
    },
    source: "export default function workflow() { return null; }",
    sourceHash: "sha256:test",
    args: {},
    status: "running",
    createdAt: "2026-05-29T00:00:00.000Z",
    updatedAt: "2026-05-29T00:00:01.000Z",
    events: [
      {
        sequence: 1,
        type: "status",
        at: "2026-05-29T00:00:01.000Z",
        status: "running",
      },
    ],
    steps: [],
    ...overrides,
  };
}

const taskCreatedEvent = (
  workspaceId: string,
  toolCallId: string,
  taskId: string,
  timestamp: number
): WorkspaceChatMessage => ({ type: "task-created", workspaceId, toolCallId, taskId, timestamp });

const workflowRunAttachedEvent = (
  workspaceId: string,
  toolCallId: string,
  runId: string,
  timestamp: number,
  run?: WorkflowRunRecord
): WorkspaceChatMessage => ({
  type: "workflow-run-attached",
  workspaceId,
  toolCallId,
  runId,
  timestamp,
  ...(run != null ? { run } : {}),
});

const TEST_MODEL = "claude-sonnet-4";

function createReleaseGate(): { release: () => void; wait: Promise<void> } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

function createActivitySnapshot(
  recency: number,
  overrides: Partial<WorkspaceActivitySnapshot> = {}
): WorkspaceActivitySnapshot {
  return {
    recency,
    streaming: true,
    lastModel: TEST_MODEL,
    lastThinkingLevel: null,
    ...overrides,
  };
}

function mockBackgroundActivityTransition(
  workspaceId: string,
  initialSnapshot: WorkspaceActivitySnapshot,
  nextSnapshots: WorkspaceActivitySnapshot[]
): () => void {
  const gate = createReleaseGate();
  mockActivityList.mockResolvedValue({ [workspaceId]: initialSnapshot });
  mockActivitySubscribe.mockImplementation(async function* (
    _input?: void,
    options?: { signal?: AbortSignal }
  ): AsyncGenerator<WorkspaceActivityEvent, void, unknown> {
    await gate.wait;
    if (options?.signal?.aborted) {
      return;
    }

    for (const activity of nextSnapshots) {
      yield { type: "activity", workspaceId, activity };
    }

    await waitForAbortSignal(options?.signal);
  });
  return gate.release;
}

function streamStartEvent(
  workspaceId: string,
  messageId: string,
  overrides: Partial<StreamStartEvent> = {}
): WorkspaceChatMessage {
  return {
    type: "stream-start",
    workspaceId,
    messageId,
    historySequence: 1,
    model: TEST_MODEL,
    startTime: Date.now(),
    ...overrides,
  };
}

function queuedFollowUpEvent(workspaceId: string, text: string): WorkspaceChatMessage {
  return {
    type: "queued-message-changed",
    workspaceId,
    queuedMessages: [text],
    displayText: text,
  };
}

function compactionRequestEvent(
  id: string,
  followUpContent?: CompactionFollowUpRequest,
  timestamp = Date.now(),
  historySequence = 1
): WorkspaceChatMessage {
  return {
    type: "message",
    id,
    role: "user",
    parts: [{ type: "text", text: "/compact" }],
    metadata: {
      historySequence,
      timestamp,
      muxMetadata: {
        type: "compaction-request",
        rawCommand: "/compact",
        parsed: {
          model: TEST_MODEL,
          ...(followUpContent ? { followUpContent } : {}),
        },
      },
    },
  };
}

function compactionFollowUp(
  overrides: Partial<CompactionFollowUpRequest> = {}
): CompactionFollowUpRequest {
  return {
    text: "continue after compaction",
    model: TEST_MODEL,
    agentId: "exec",
    ...overrides,
  };
}

/**
 * Cast `store` to expose internal fields a test needs to inspect/mutate.
 * Centralizes the verbose `as unknown as { ... }` pattern.
 */
function getInternal<T>(store: WorkspaceStore): T {
  return store as unknown as T;
}

function seedPinnedTodos(store: WorkspaceStore, workspaceId: string, todos: TodoItem[]): void {
  const aggregator = store.getAggregator(workspaceId);
  if (!aggregator) {
    throw new Error(`Missing aggregator for ${workspaceId}`);
  }

  aggregator.handleStreamStart({
    type: "stream-start",
    workspaceId,
    messageId: `${workspaceId}-stream`,
    historySequence: 1,
    model: "claude-sonnet-4",
    startTime: 1_000,
  });
  aggregator.handleToolCallStart({
    type: "tool-call-start",
    workspaceId,
    messageId: `${workspaceId}-stream`,
    toolCallId: `${workspaceId}-todo-write`,
    toolName: "todo_write",
    args: { todos },
    tokens: 10,
    timestamp: 1_001,
  });
  aggregator.handleToolCallEnd({
    type: "tool-call-end",
    workspaceId,
    messageId: `${workspaceId}-stream`,
    toolCallId: `${workspaceId}-todo-write`,
    toolName: "todo_write",
    result: { success: true },
    timestamp: 1_002,
  });
}

describe("WorkspaceStore", () => {
  let store: WorkspaceStore;
  let mockOnModelUsed: Mock<(model: string) => void>;

  beforeEach(() => {
    // Reset, not just clear: many tests install a lasting mockImplementation (openChat,
    // mockBackgroundActivityTransition), and a leftover one feeds events into the next
    // test, which then fails or passes depending on test order (`bun test --seed <n>`).
    mockOnChat.mockReset();
    mockOnChat.mockImplementation(idleOnChat);
    mockGetSessionUsage.mockReset();
    mockGetSessionUsage.mockImplementation(noSessionUsage);
    mockGetSubagentUsage.mockReset();
    mockGetSubagentUsage.mockImplementation(noSubagentUsage);
    mockActivitySubscribe.mockReset();
    mockActivitySubscribe.mockImplementation(idleActivitySubscription);
    mockHistoryLoadMore.mockClear();
    mockActivityList.mockClear();
    mockTerminalActivitySubscribe.mockClear();
    mockGetProvidersConfig.mockClear();
    mockOnProvidersConfigChanged.mockClear();
    mockResumeStream.mockClear();
    mockSendMessage.mockClear();
    providerConfigChanges = createControllableAsyncIterable<void>();
    global.window.localStorage?.clear?.();
    mockHistoryLoadMore.mockResolvedValue({
      messages: [],
      nextCursor: null,
      hasOlder: false,
    });
    mockActivityList.mockResolvedValue({});
    mockOnModelUsed = mock(() => undefined);
    store = new WorkspaceStore(mockOnModelUsed);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
    store.setClient(mockClient as any);
  });

  const createResponseCompleteSpy = () => mock((_event: ResponseCompleteEvent) => undefined);

  /** Dispose the current store and replace it with a fresh instance (no client attached). */
  const resetStore = (options?: WorkspaceStoreOptions) => {
    store.dispose();
    store = new WorkspaceStore(mockOnModelUsed, options);
  };

  const recreateStore = (
    onResponseComplete?: ReturnType<typeof createResponseCompleteSpy>,
    options?: WorkspaceStoreOptions
  ) => {
    resetStore(options);
    if (onResponseComplete) {
      store.setOnResponseComplete(onResponseComplete);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
    store.setClient(mockClient as any);
  };

  const expectResponseComplete = (
    onResponseComplete: ReturnType<typeof createResponseCompleteSpy>,
    event: Record<string, unknown>
  ) => {
    expect(onResponseComplete).toHaveBeenCalledTimes(1);
    expect(onResponseComplete).toHaveBeenCalledWith(event);
  };

  /**
   * Feed `workspaceId`'s onChat subscription from a controllable iterable, the way the
   * backend delivers events. `send` resolves after the store handled the events (onChat
   * delivery hops through microtasks). Call before the workspace subscribes.
   */
  const openChat = (workspaceId: string) => {
    const chat = createControllableAsyncIterable<WorkspaceChatMessage>();
    mockOnChat.mockImplementation(async function* (input, options) {
      if (input?.workspaceId !== workspaceId) {
        await waitForAbortSignal(options?.signal);
        return;
      }
      options?.signal?.addEventListener("abort", () => chat.close(), { once: true });
      yield* chat.iterable;
    });
    return async (...events: WorkspaceChatMessage[]) => {
      for (const event of events) chat.push(event);
      await tick(0);
    };
  };

  afterEach(() => {
    store.dispose();
  });

  function captureSpeech(workspaceId: string) {
    const spoken: string[] = [];
    const unsubscribe = store.subscribeToSpeech(workspaceId, {
      text: (text) => spoken.push(text),
      flush: () => spoken.push("flush"),
      interrupt: () => spoken.push("stop"),
    });
    return { spoken, unsubscribe };
  }

  it("speaks only new live assistant prose, including progress before a tool", async () => {
    const workspaceId = "speech";
    const messageId = "reply";
    const send = openChat(workspaceId);
    createAndAddWorkspace(store, workspaceId);
    const { spoken, unsubscribe } = captureSpeech(workspaceId);
    const part = { workspaceId, messageId, tokens: 1, timestamp: 1000 };
    const delta = (text: string): ChatEvent<"stream-delta"> => ({
      ...part,
      type: "stream-delta",
      delta: text,
    });
    await send(
      createHistoryMessageEvent("history", 1),
      streamStartEvent(workspaceId, messageId, { replay: true, historySequence: 2 }),
      delta("buffered"),
      caughtUpEvent(),
      { ...delta("replayed"), replay: true },
      { ...part, type: "reasoning-delta", delta: "hidden" },
      delta("progress"),
      {
        ...part,
        type: "tool-call-start",
        toolCallId: "call",
        toolName: "bash",
        args: { script: "pwd" },
      },
      bashOutputEvent(workspaceId, "call", "private output")
    );
    expect(spoken).toEqual(["progress", "flush"]);
    await send(
      { ...delta("refusal"), timestamp: 1001 },
      { type: "stream-rewind", workspaceId, messageId, fromTimestamp: 1001, timestamp: 1002 },
      { ...delta("answer"), timestamp: 1003 },
      streamEndEvent(workspaceId, messageId, {
        metadata: { model: TEST_MODEL, historySequence: 2, timestamp: 1004 },
      })
    );
    expect(spoken).toEqual(["progress", "flush", "refusal", "stop", "answer", "flush"]);
    spoken.length = 0;
    await send(
      streamStartEvent(workspaceId, "compact", {
        agentId: "compact",
        mode: "compact",
        historySequence: 3,
      }),
      { ...delta("internal summary"), messageId: "compact" },
      streamEndEvent(workspaceId, "compact", {
        metadata: { model: TEST_MODEL, historySequence: 3 },
      }),
      createUserMessageEvent("user", "follow-up", 4, 2000),
      streamStartEvent(workspaceId, "next", { historySequence: 5 })
    );
    store.setInterrupting(workspaceId);
    await send({ ...delta("too late"), messageId: "next" });
    expect(spoken).toEqual(["stop", "stop"]);
    unsubscribe();
    await send(createUserMessageEvent("muted", "quiet", 6, 3000));
    expect(spoken).toEqual(["stop", "stop"]);
  });

  describe("toast-only events through the store", () => {
    const notice = (workspaceId: string, message: string): WorkspaceChatMessage => ({
      type: "plugin-hook-notice",
      workspaceId,
      plugin: "guard",
      message,
    });
    const budget = (workspaceId: string, message: string): WorkspaceChatMessage => ({
      type: "goal-budget-limited",
      workspaceId,
      goalId: "goal-1",
      causedByChild: true,
      childWorkspaceId: "child-1",
      message,
    });
    const drainToasts = (workspaceId: string): string[] => {
      const shown: string[] = [];
      for (let message = peekChatError(workspaceId); message != null; ) {
        shown.push(message);
        dismissChatError(workspaceId, message);
        message = peekChatError(workspaceId);
      }
      return shown;
    };

    it("a live plugin hook notice and goal-budget event queue their toasts", async () => {
      const workspaceId = "live-toast-events";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);
      await send(caughtUpEvent());

      await send(notice(workspaceId, "Checked the command."), budget(workspaceId, "Over budget."));

      expect(drainToasts(workspaceId)).toEqual([
        "Plugin guard: Checked the command.",
        "Over budget.",
      ]);
    });

    it("live notices that arrive before a failed history replay still show their toasts", async () => {
      const workspaceId = "failed-replay-toast-events";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send(notice(workspaceId, "Checked the command."), budget(workspaceId, "Over budget."));
      await send(caughtUpEvent({ replay: "full", historyReplayStatus: "failed" }));

      expect(drainToasts(workspaceId)).toEqual([
        "Plugin guard: Checked the command.",
        "Over budget.",
      ]);
    });

    it("live notices that arrive during a reconnect replay still show their toasts", async () => {
      const workspaceId = "buffered-toast-events";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      // The server never replays these: one before caught-up is live, buffered until history loads.
      await send(notice(workspaceId, "Checked the command."), budget(workspaceId, "Over budget."));
      await send(caughtUpEvent());

      expect(drainToasts(workspaceId)).toEqual([
        "Plugin guard: Checked the command.",
        "Over budget.",
      ]);
    });
  });

  it("shows a refused session tape replay as an error and does not retry it", async () => {
    // A mapped tape the backend refuses (here: missing) must end the skeleton with a visible
    // reason, keep sends closed and not resubscribe: a retry can only be refused again. Served
    // by the backend's real onChat entry point, with no services behind it.
    const workspaceId = "tape-refused-workspace";
    const savedEnv = {
      XUM_REPLAY_TAPES: process.env.XUM_REPLAY_TAPES,
      XUM_E2E: process.env.XUM_E2E,
      XUM_REPLAY_HARNESS: process.env.XUM_REPLAY_HARNESS,
    };
    process.env.XUM_REPLAY_TAPES = JSON.stringify({ [workspaceId]: "/nonexistent/missing.jsonl" });
    // The perf harness markers: outside them the backend refuses before reading the tape.
    process.env.XUM_E2E = "1";
    process.env.XUM_REPLAY_HARNESS = "1";
    markSessionTapeReplayEgressBlocked();
    const context = {} as unknown as ORPCContext;
    mockOnChat.mockImplementation(async function* (input, options) {
      yield* subscribeWorkspaceChat(context, { workspaceId: input!.workspaceId }, options?.signal, {
        validateOutput: true,
      });
    });
    try {
      createAndAddWorkspace(store, workspaceId);
      const showsRefusal = () =>
        store
          .getWorkspaceState(workspaceId)
          .messages.some(
            (message) => message.type === "stream-error" && message.error.includes("unreadable")
          );
      expect(await waitUntil(showsRefusal)).toBe(true);
      // Past the first retry backoff (SUBSCRIPTION_RETRY_BASE_MS): a retry would subscribe again.
      await tick(400);
      expect(mockOnChat).toHaveBeenCalledTimes(1);
      const state = store.getWorkspaceState(workspaceId);
      expect(state.isHydratingTranscript).toBe(false);
      expect(state.loading).toBe(false);
      expect(state.isTranscriptCaughtUp).toBe(false);
      // Not a model stream failure: no "Stream interrupted" barrier and no Retry/auto-retry.
      expect(state.messages.at(-1)).toMatchObject({ errorType: "session_tape_replay" });
      const interruption = getInterruptionContext(state.messages);
      expect(interruption.hasInterruptedStream).toBe(false);
      expect(interruption.isEligibleForAutoRetry).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each([false, true])(
    "suppresses recorded side effects when the renderer replays a session tape (%p)",
    async (replaying) => {
      // A replayed tape's events never ran here: no git/review refresh.
      const workspaceId = `tape-side-effects-${String(replaying)}`;
      const api = global.window.api as { isSessionTapeReplay?: boolean };
      api.isSessionTapeReplay = replaying;
      try {
        const send = openChat(workspaceId);
        createAndAddWorkspace(store, workspaceId);
        const messageId = "tape-stream";
        await send(
          caughtUpEvent(),
          {
            type: "stream-start",
            workspaceId,
            messageId,
            historySequence: 1,
            model: TEST_MODEL,
            startTime: 1,
          },
          toolCallEndEvent(workspaceId, "tool-1", "bash", { output: "ok" }, { messageId }),
          {
            type: "stream-error",
            messageId,
            error: "Unauthorized",
            errorType: "authentication",
          }
        );
        expect(
          await waitUntil(() => store.getWorkspaceState(workspaceId).messages.length > 0)
        ).toBe(true);
        expect(store.getFileModifyingToolMs(workspaceId) === undefined).toBe(replaying);
      } finally {
        delete api.isSessionTapeReplay;
      }
    }
  );

  it.each([
    ["stream-abort", "full"],
    ["error", "full"],
    ["stream-abort", "since"],
    ["error", "since"],
    ["stream-abort", "live"],
    ["error", "live"],
  ])("keeps the successor streaming after %s during %s replay", async (terminal, mode) => {
    const workspaceId = `replay-successor-${terminal}`;
    const emitter = new EventEmitter();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let messageId = "engine-A";
    const info = () => ({
      messageId,
      model: "anthropic:claude-test",
      historySequence: 1,
      startTime: 1,
      parts: [],
      currentStepStartIndex: 0,
      stepStartIndices: [0],
      toolCompletionTimestamps: new Map<string, number>(),
    });
    const publish = (replay = false) => {
      emitter.emit("stream-start", { ...info(), type: "stream-start", workspaceId, replay });
      emitter.emit("stream-delta", {
        type: "stream-delta",
        workspaceId,
        messageId,
        delta: "successor text",
        timestamp: 30,
        replay,
      });
      emitter.emit("reasoning-delta", {
        type: "reasoning-delta",
        workspaceId,
        messageId,
        delta: "successor reasoning",
        timestamp: 30,
        replay,
      });
      emitter.emit("tool-call-start", {
        type: "tool-call-start",
        workspaceId,
        messageId,
        toolCallId: "tool-B",
        toolName: "bash",
        args: { script: "pwd" },
        tokens: 1,
        timestamp: 31,
        replay,
      });
      emitter.emit("tool-call-end", {
        type: "tool-call-end",
        workspaceId,
        messageId,
        toolCallId: "tool-B",
        toolName: "bash",
        result: "result-B",
        timestamp: 32,
        replay,
      });
    };
    const h = await createAgentSessionHarness({
      workspaceId,
      aiEmitter: emitter,
      aiServiceOverrides: {
        isStreaming: () => true,
        getStreamInfo: info,
        replayStream: async () => {
          if (mode === "live") {
            entered.resolve();
            await release.promise;
          }
          publish(true);
        },
      },
      initStateManagerOverrides: { replayInit: () => Promise.resolve() },
    });
    await h.historyService.appendToHistory(workspaceId, createMuxMessage("seed", "user", "seed"));
    const read = h.historyService.readPartial.bind(h.historyService);
    spyOn(h.historyService, "readPartial").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return read(...args);
    });
    const coordinator = (h.session as unknown as { coordinator: TurnCoordinator }).coordinator;
    let operation: OperationId | undefined;
    const send = spyOn(h.session, "sendMessage").mockImplementation(() => {
      operation = coordinator.registerOperation(coordinator.turnId);
      messageId = "engine-B";
      publish();
      return Promise.resolve(Ok(undefined));
    });
    const context = {
      workspaceService: { getOrCreateSession: () => h.session },
    } as unknown as ORPCContext;
    const trace: OnChatEvent[] = [];
    const consumed = Promise.withResolvers<void>();
    mockOnChat.mockImplementation(async function* (_input, options) {
      for await (const event of subscribeWorkspaceChat(
        context,
        {
          workspaceId,
          mode:
            mode === "live"
              ? { type: "live" }
              : mode === "since"
                ? {
                    type: "since",
                    cursor: {
                      history: { messageId: "seed", historySequence: 0 },
                      stream: { messageId: "engine-A", lastTimestamp: 10 },
                    },
                  }
                : undefined,
        },
        options?.signal
      )) {
        trace.push(event);
        yield event;
        if (event.type === "caught-up") consumed.resolve();
      }
    });
    try {
      createAndAddWorkspace(store, workspaceId);
      await entered.promise;
      h.session.queueMessage("queued successor");
      emitter.emit(terminal, {
        type: terminal,
        workspaceId,
        messageId: "engine-A",
        error: "failed A",
        errorType: "unknown",
        abortReason: "user",
        metadata: {},
        parts: [],
      });
      expect(send).toHaveBeenCalledTimes(1);
      release.resolve();
      expect(await waitUntil(() => trace.some((event) => event.type === "caught-up"))).toBe(true);
      await consumed.promise;
      const aggregator = store.getAggregator(workspaceId)!;
      expect(store.getWorkspaceState(workspaceId).canInterrupt).toBe(true);
      expect(aggregator.getActiveStreamMessageId()).toBe("engine-B");
      expect(aggregator.getStreamLifecycle()?.phase).toBe("streaming");
      const successor = aggregator.getAllMessages().find((message) => message.id === "engine-B")!;
      expect(
        successor.parts.filter((part) => part.type === "text").map((part) => part.text)
      ).toEqual(["successor text"]);
      expect(
        successor.parts.filter((part) => part.type === "reasoning").map((part) => part.text)
      ).toEqual(["successor reasoning"]);
      expect(successor.parts.filter((part) => part.type === "dynamic-tool")).toHaveLength(1);
      expect(successor.parts.find((part) => part.type === "dynamic-tool")).toMatchObject({
        state: "output-available",
        output: "result-B",
      });
      emitter.emit("stream-delta", {
        type: "stream-delta",
        workspaceId,
        messageId: "engine-B",
        delta: " still live",
        timestamp: 40,
      });
      expect(
        await waitUntil(() =>
          JSON.stringify(aggregator.getDisplayedMessages()).includes("still live")
        )
      ).toBe(true);
    } finally {
      release.resolve();
      store.dispose();
      if (operation) coordinator.finishStartup(operation);
      h.session.clearQueue();
      await h.session.dispose();
      await h.cleanup();
    }
  });

  describe("provider config changes", () => {
    it("clears provider-fixable abandoned retry state without resuming the stream", async () => {
      const workspaceId = "provider-config-clears-authentication";
      mockChatScript(
        [caughtUpEvent(), { type: "auto-retry-abandoned", reason: "authentication" }],
        { keepOpen: true }
      );
      createAndAddWorkspace(store, workspaceId);

      expect(
        await waitUntil(
          () =>
            store.getWorkspaceState(workspaceId).autoRetryStatus?.type === "auto-retry-abandoned"
        )
      ).toBe(true);

      providerConfigChanges.push(undefined);

      expect(
        await waitUntil(() => store.getWorkspaceState(workspaceId).autoRetryStatus === null)
      ).toBe(true);
      expect(mockResumeStream).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it("preserves abandoned retry state that provider settings cannot fix", async () => {
      const workspaceId = "provider-config-keeps-context-error";
      mockChatScript(
        [caughtUpEvent(), { type: "auto-retry-abandoned", reason: "context_exceeded" }],
        { keepOpen: true }
      );
      createAndAddWorkspace(store, workspaceId);

      expect(
        await waitUntil(
          () =>
            store.getWorkspaceState(workspaceId).autoRetryStatus?.type === "auto-retry-abandoned"
        )
      ).toBe(true);

      providerConfigChanges.push(undefined);
      await tick();

      expect(store.getWorkspaceState(workspaceId).autoRetryStatus).toEqual({
        type: "auto-retry-abandoned",
        reason: "context_exceeded",
      });
      expect(mockResumeStream).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    });
  });

  describe("recency calculation for new workspaces", () => {
    it("should calculate recency from createdAt when workspace is added", () => {
      const workspaceId = "test-workspace";
      const createdAt = new Date().toISOString();

      createAndAddWorkspace(store, workspaceId, { name: "test-branch", createdAt }, false);

      // Get state - should have recency based on createdAt
      const state = store.getWorkspaceState(workspaceId);

      // Recency should be based on createdAt, not null or 0
      expect(state.recencyTimestamp).not.toBeNull();
      expect(state.recencyTimestamp).toBe(new Date(createdAt).getTime());

      // Check that workspace appears in recency map with correct timestamp
      const recency = store.getWorkspaceRecency();
      expect(recency[workspaceId]).toBe(new Date(createdAt).getTime());
    });

    it("should maintain createdAt-based recency after CAUGHT_UP with no messages", async () => {
      const workspaceId = "test-workspace-2";
      const createdAt = new Date().toISOString();

      // Setup mock stream
      mockChatScript([{ type: "caught-up", historyReplayStatus: "complete" }, tick(10)], {
        keepOpen: true,
      });

      createAndAddWorkspace(store, workspaceId, { name: "test-branch-2", createdAt });

      // Check initial recency
      const initialState = store.getWorkspaceState(workspaceId);
      expect(initialState.recencyTimestamp).toBe(new Date(createdAt).getTime());

      // Wait for async processing
      await tick(10);

      // Recency should still be based on createdAt
      const stateAfterCaughtUp = store.getWorkspaceState(workspaceId);
      expect(stateAfterCaughtUp.recencyTimestamp).toBe(new Date(createdAt).getTime());
      expect(stateAfterCaughtUp.isHydratingTranscript).toBe(false);

      // Verify recency map
      const recency = store.getWorkspaceRecency();
      expect(recency[workspaceId]).toBe(new Date(createdAt).getTime());
    });
  });

  describe("subscription", () => {
    it("should call listener when workspace state changes", async () => {
      const listener = mock(() => undefined);
      const unsubscribe = store.subscribe(listener);

      // Setup mock stream
      mockChatScript([Promise.resolve(), { type: "caught-up", historyReplayStatus: "complete" }]);

      // Add workspace (should trigger IPC subscription)
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS);

      // Wait for async processing
      await tick(10);

      expect(listener).toHaveBeenCalled();

      unsubscribe();
    });

    it("should allow unsubscribe", async () => {
      const listener = mock(() => undefined);
      const unsubscribe = store.subscribe(listener);

      // Setup mock stream
      mockChatScript([Promise.resolve(), { type: "caught-up", historyReplayStatus: "complete" }]);

      // Unsubscribe before adding workspace (which triggers updates)
      unsubscribe();
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS);

      // Wait for async processing
      await tick(10);

      expect(listener).not.toHaveBeenCalled();
    });

    it("applies a message-batch exactly like its rows (#4868)", async () => {
      const replayed = [1, 2, 3].map((seq) => createHistoryMessageEvent(`history-${seq}`, seq));
      const live = [4, 5].map((seq) => createHistoryMessageEvent(`live-${seq}`, seq));
      const batch = (rows: WorkspaceChatMessage[]): OnChatEvent => ({
        type: "message-batch",
        messages: rows.flatMap((row) => (row.type === "message" ? [row] : [])),
      });
      // Before caught-up the rows go to the replay buffer; after it, down the live path.
      const scripts: Record<string, OnChatEvent[]> = {
        batched: [batch(replayed), fullCaughtUpEvent(3, "history-3"), batch(live)],
        single: [...replayed, fullCaughtUpEvent(3, "history-3"), ...live],
      };
      mockOnChat.mockImplementation(async function* (input, options) {
        yield* scripts[input?.workspaceId ?? ""] ?? [];
        await waitForAbortSignal(options?.signal);
      });

      const transcript = async (workspaceId: string) => {
        createAndAddWorkspace(store, workspaceId);
        expect(
          await waitUntil(() => store.getWorkspaceState(workspaceId).messages.length === 5)
        ).toBe(true);
        return JSON.stringify(store.getWorkspaceState(workspaceId).messages);
      };
      expect(await transcript("batched")).toBe(await transcript("single"));
    });
  });

  describe("active workspace subscriptions", () => {
    // #6823: on desktop the lazy cards' chunk evaluated after the first rows committed, so tool
    // rows showed header-only cards for 1-2 frames. #7004: requesting it on every selection made
    // chats without tool rows wait for it, so desktop requests it once, at idle after the first
    // caught-up. The browser never requests it for a chat without tool calls (T3 #5971).
    it.each([
      ["desktop", true, 1],
      ["browser", false, 0],
    ] as const)(
      "requests the tool cards once after the first caught-up in %s mode",
      async (_mode, desktop, requests) => {
        mockOnChat.mockImplementation(async function* (_input, options) {
          yield caughtUpEvent();
          await waitForAbortSignal(options?.signal);
        });
        const [first, second] = [`tool-cards-a-${_mode}`, `tool-cards-b-${_mode}`];
        createAndAddWorkspace(store, first, {}, false);
        createAndAddWorkspace(store, second, {}, false);
        await tick(0);
        onChatCallsAtToolCardRequest.length = 0;
        const api = global.window.api as { getIsRosetta?: () => Promise<boolean> };
        if (desktop) api.getIsRosetta = () => Promise.resolve(false);
        try {
          for (const [index, workspaceId] of [first, second, first].entries()) {
            store.setActiveWorkspaceId(workspaceId);
            // Selection itself never requests the cards.
            expect(onChatCallsAtToolCardRequest).toHaveLength(index === 0 ? 0 : requests);
            expect(await waitUntil(() => store.isWorkspaceTranscriptCaughtUp(workspaceId))).toBe(
              true
            );
            await tick(0); // the idle fallback (no requestIdleCallback in bun)
            expect(onChatCallsAtToolCardRequest).toHaveLength(requests);
          }
        } finally {
          delete api.getIsRosetta;
        }
      }
    );
    it("does not start onChat until workspace becomes active", async () => {
      const workspaceId = "inactive-workspace";
      createAndAddWorkspace(store, workspaceId, {}, false);

      await tick(0);
      expect(mockOnChat).not.toHaveBeenCalled();

      store.setActiveWorkspaceId(workspaceId);
      await tick(0);

      expect(mockOnChat).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId }),
        expect.anything()
      );
    });
    // #4662: workspace-open git/PR probes wait on this gate, so it must open on every way
    // the first replay can settle, or the probes would never run for the workspace.
    it.each(["caught-up", "attempt end", "switch away"] as const)(
      "reports the chat replay pending until %s",
      async (settle) => {
        const workspaceId = `workspace-replay-gate-${settle.replace(" ", "-")}`;
        const firstAttempt = createControllableAsyncIterable<WorkspaceChatMessage>();
        let subscriptions = 0;
        mockOnChat.mockImplementation(async function* (input, options) {
          if (input?.workspaceId !== workspaceId || subscriptions++ > 0) {
            await waitForAbortSignal(options?.signal);
            return;
          }
          options?.signal?.addEventListener("abort", () => firstAttempt.close(), { once: true });
          yield* firstAttempt.iterable;
        });
        createAndAddWorkspace(store, workspaceId);
        expect(store.isWorkspaceChatReplayPending(workspaceId)).toBe(true);
        expect(await waitUntil(() => subscriptions === 1)).toBe(true);

        let notified = false;
        const unsubscribe = store.subscribeKey(workspaceId, () => {
          notified ||= !store.isWorkspaceChatReplayPending(workspaceId);
        });
        if (settle === "caught-up") firstAttempt.push(caughtUpEvent());
        else if (settle === "attempt end") firstAttempt.close();
        else createAndAddWorkspace(store, `${workspaceId}-other`);

        expect(await waitUntil(() => notified)).toBe(true);
        expect(store.isWorkspaceChatReplayPending(workspaceId)).toBe(false);
        unsubscribe();
        mockChatScript([], { keepOpen: true });
      }
    );

    it("drops the kept pre-replay usage when a full replay attempt ends before caught-up", async () => {
      // A full replay keeps the last usage on screen until caught-up; if the attempt ends
      // first, that snapshot must go so stale live usage is not shown while retries continue.
      const workspaceId = "workspace-usage-snapshot-retry";
      const attempts = Array.from({ length: 3 }, () =>
        createControllableAsyncIterable<WorkspaceChatMessage>()
      );
      let subscriptions = 0;
      mockOnChat.mockImplementation(async function* (input, options) {
        if (input?.workspaceId !== workspaceId) {
          await waitForAbortSignal(options?.signal);
          return;
        }
        const events = attempts[subscriptions++];
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => subscriptions === 1)).toBe(true);
      attempts[0].push(caughtUpEvent());
      attempts[0].push({
        type: "stream-start",
        workspaceId,
        messageId: "msg-live",
        historySequence: 1,
        model: "anthropic:claude-sonnet-4-20250514",
        startTime: 1_000,
      });
      attempts[0].push({
        type: "usage-delta",
        workspaceId,
        messageId: "msg-live",
        usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
        cumulativeUsage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      });
      expect(
        await waitUntil(() => store.getWorkspaceUsage(workspaceId).liveUsage !== undefined)
      ).toBe(true);

      attempts[0].close();
      expect(await waitUntil(() => subscriptions === 2)).toBe(true);
      // The retry is a full replay that has not caught up: the snapshot stands in.
      expect(store.getWorkspaceUsage(workspaceId).liveUsage).toBeDefined();

      let usageNotified = false;
      const unsubscribe = store.subscribeUsage(workspaceId, () => {
        usageNotified = true;
      });
      attempts[1].close();
      expect(await waitUntil(() => usageNotified)).toBe(true);
      expect(store.getWorkspaceUsage(workspaceId).liveUsage).toBeUndefined();
      unsubscribe();
      mockChatScript([], { keepOpen: true });
    });

    it("keeps transcript hydration active across full replay resets", async () => {
      const workspaceId = "workspace-full-replay-hydration";

      mockChatScript(
        [
          // Full replay path emits history rows before the caught-up marker.
          createHistoryMessageEvent("history-before-caught-up", 11),
        ],
        { keepOpen: true }
      );

      createAndAddWorkspace(store, workspaceId, {}, false);
      store.setActiveWorkspaceId(workspaceId);

      await tick(10);

      // Hydration should stay active until an authoritative caught-up marker arrives,
      // even if replay reset rebuilt transient state.
      expect(store.getWorkspaceState(workspaceId).isHydratingTranscript).toBe(true);
    });

    it.each([
      ["end", false],
      ["end", true],
      ["error", false],
      ["error", true],
      ["client reconnect", false],
      ["client reconnect", true],
    ] as const)(
      "keeps hydration active through %s backoff with cached history %s",
      async (termination, cached) => {
        const workspaceId = "workspace-retry-hydration";
        const client = mockClient as unknown as Parameters<WorkspaceStore["setClient"]>[0];
        const attempts = Array.from({ length: 3 }, () =>
          createControllableAsyncIterable<WorkspaceChatMessage>()
        );
        let subscriptions = 0;
        mockOnChat.mockImplementation(async function* (_input, options) {
          const events = attempts[subscriptions++];
          options?.signal?.addEventListener("abort", () => events.close(), { once: true });
          yield* events.iterable;
          if (termination === "error" && !options?.signal?.aborted) {
            throw new Error("onChat transport failed");
          }
        });
        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => subscriptions === 1)).toBe(true);
        if (cached) {
          attempts[0].push(createHistoryMessageEvent("history-1", 1));
          attempts[0].push(fullCaughtUpEvent());
          expect(
            await waitUntil(() => store.getWorkspaceState(workspaceId).isTranscriptCaughtUp)
          ).toBe(true);
        }
        const cachedMessages = store.getWorkspaceState(workspaceId).messages;
        expect(cachedMessages).toHaveLength(cached ? 1 : 0);
        const observed: Array<{ isHydratingTranscript: boolean; canInterrupt: boolean }> = [];
        const unsubscribe = store.subscribeKey(workspaceId, () => {
          const { isHydratingTranscript, canInterrupt } = store.getWorkspaceState(workspaceId);
          observed.push({ isHydratingTranscript, canInterrupt });
        });

        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) {
            attempts[attempt].push({
              type: "stream-start",
              workspaceId,
              messageId: "buffered-stream",
              model: "openai:gpt-4o-mini",
              historySequence: 2,
              startTime: 1_000,
            });
            expect(await waitUntil(() => store.getWorkspaceState(workspaceId).canInterrupt)).toBe(
              true
            );
          }
          const previousUpdates = observed.length;
          if (termination === "client reconnect") store.setClient(null);
          else attempts[attempt].close();
          expect(await waitUntil(() => observed.length > previousUpdates)).toBe(true);
          expect(subscriptions).toBe(attempt + 1);
          expect(observed.every((state) => state.isHydratingTranscript)).toBe(true);
          expect(observed.at(-1)?.canInterrupt).toBe(false);
          if (termination === "client reconnect") store.setClient(client);
          expect(await waitUntil(() => subscriptions === attempt + 2)).toBe(true);
          const replayState = store.getWorkspaceState(workspaceId);
          expect(replayState.isHydratingTranscript).toBe(true);
          expect(replayState.isTranscriptCaughtUp).toBe(false);
          expect(replayState.messages).toEqual(cachedMessages);
        }
        unsubscribe();

        if (cached) attempts[2].push(createHistoryMessageEvent("history-1", 1));
        attempts[2].push(cached ? sinceCaughtUpEvent() : fullCaughtUpEvent());
        expect(
          await waitUntil(() => store.getWorkspaceState(workspaceId).isTranscriptCaughtUp)
        ).toBe(true);
        expect(store.getWorkspaceState(workspaceId).isHydratingTranscript).toBe(false);
        expect(store.getWorkspaceState(workspaceId).messages).toEqual(cachedMessages);
        mockChatScript([], { keepOpen: true });
      }
    );

    it("waits for a client before hydration and clears it on deactivation during backoff", async () => {
      const client = mockClient as unknown as Parameters<WorkspaceStore["setClient"]>[0];
      store.setClient(null);
      const workspaceId = "workspace-pending-client";
      createAndAddWorkspace(store, workspaceId);
      expect(store.getWorkspaceState(workspaceId).isHydratingTranscript).toBe(false);
      const events = createControllableAsyncIterable<WorkspaceChatMessage>();
      mockOnChat.mockImplementation(async function* () {
        yield* events.iterable;
      });
      store.setClient(client);
      expect(await waitUntil(() => mockOnChat.mock.calls.length > 0)).toBe(true);
      const updates: boolean[] = [];
      const unsubscribe = store.subscribeKey(workspaceId, () => {
        updates.push(store.getWorkspaceState(workspaceId).isHydratingTranscript);
      });
      events.close();
      expect(await waitUntil(() => updates.length > 0)).toBe(true);
      expect(updates.every(Boolean)).toBe(true);
      store.setActiveWorkspaceId(null);
      expect(store.getWorkspaceState(workspaceId).isHydratingTranscript).toBe(false);
      unsubscribe();
      mockChatScript([], { keepOpen: true });
    });

    it("logs a server event-validation failure as the client receives it, then retries", async () => {
      // oRPC validates each yielded event against the chat schema and fails the stream; the
      // server's own validation throws the identical error (#4868). It crosses a real oRPC
      // message-port transport, like the desktop app's, which sends only the error's code and
      // message: its `cause` (the schema issues) is never serialized (#5082).
      const workspaceId = "workspace-event-validation-failed";
      const serverRouter = {
        // eslint-disable-next-line @typescript-eslint/require-await -- an event iterator source
        onChat: os.output(eventIterator(WorkspaceChatMessageSchema)).handler(async function* () {
          // A stream-delta without its required token count.
          yield {
            type: "stream-delta",
            workspaceId,
            messageId: "live",
            delta: "text",
            timestamp: 1,
          } as unknown as WorkspaceChatMessage;
        }),
      };
      const { port1, port2 } = new MessageChannel();
      new RPCHandler(serverRouter).upgrade(port2);
      port2.start();
      const transport: RouterClient<typeof serverRouter> = createORPCClient(
        new MessagePortLink({ port: port1 })
      );
      port1.start();
      let subscriptions = 0;
      mockOnChat.mockImplementation(async function* (_input, options) {
        // Only the first attempt reaches the server; the retry just stays open.
        if (subscriptions++ > 0) return await waitForAbortSignal(options?.signal);
        yield* await transport.onChat(undefined, { signal: options?.signal });
      });
      const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => subscriptions === 2)).toBe(true);
        expect(consoleError.mock.calls).toEqual([
          [
            `[WorkspaceStore] Event validation failed for ${workspaceId}: AsyncIteratorObject validation failed`,
          ],
        ]);
      } finally {
        consoleError.mockRestore();
        port1.close();
        port2.close();
        mockChatScript([], { keepOpen: true });
      }
    });

    it("warns and retries when a client change aborts the attempt mid-error", async () => {
      const workspaceId = "workspace-error-after-client-change";
      let subscriptions = 0;
      // eslint-disable-next-line require-yield -- the attempt only waits, then fails
      mockOnChat.mockImplementation(async function* (_input, options) {
        subscriptions++;
        if (subscriptions > 1) return await waitForAbortSignal(options?.signal);
        await waitForAbortSignal(options?.signal);
        // The transport fails with its own error, not an AbortError.
        throw new Error("transport closed");
      });
      const consoleWarn = spyOn(console, "warn").mockImplementation(() => undefined);
      const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => subscriptions === 1)).toBe(true);
        // A new client object, so the store treats it as a client change.
        store.setClient({ ...mockClient } as unknown as Parameters<WorkspaceStore["setClient"]>[0]);

        expect(await waitUntil(() => subscriptions === 2)).toBe(true);
        expect(consoleWarn.mock.calls.map(([message]: unknown[]) => message)).toContain(
          `[WorkspaceStore] onChat subscription aborted for ${workspaceId}; retrying...`
        );
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleWarn.mockRestore();
        consoleError.mockRestore();
        mockChatScript([], { keepOpen: true });
      }
    });

    it("keeps the pending first-message row while hidden snapshot rows stream in", async () => {
      // Skill, MCP prompt, and @file first sends persist hidden synthetic user rows before the
      // durable message; each live event bumps state, so the row must survive that bump.
      const workspaceId = "workspace-pending-row-hidden-snapshots";
      let releaseUserRow!: () => void;
      const userRowReady = new Promise<void>((resolve) => {
        releaseUserRow = resolve;
      });

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
        yield {
          type: "message",
          ...createMuxMessage("skill-snapshot-1", "user", "<agent-skill>body</agent-skill>", {
            historySequence: 1,
            timestamp: Date.now(),
            synthetic: true,
            agentSkillSnapshot: { skillName: "x", scope: "project", sha256: "abc" },
          }),
        };
        await userRowReady;
        yield {
          type: "message",
          ...createMuxMessage("user-1", "user", "Build the thing", {
            historySequence: 2,
            timestamp: Date.now(),
          }),
        };
      });

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, "openai:gpt-4o-mini", {
        content: "Build the thing",
        timestamp: Date.now(),
      });

      const userRows = () =>
        store.getWorkspaceState(workspaceId).messages.filter((message) => message.type === "user");
      // The hidden snapshot row is filtered from display, so observe its arrival through the
      // pending-stream model it resets; the pending row must still be the only visible user row.
      const sawSnapshot = await waitUntil(
        () => store.getWorkspaceState(workspaceId).pendingStreamModel === null
      );
      expect(sawSnapshot).toBe(true);
      expect(userRows()).toHaveLength(1);
      expect(userRows()[0]).toMatchObject({ isPendingSend: true });

      releaseUserRow();
      const replaced = await waitUntil(() => {
        const rows = userRows();
        return rows.length === 1 && rows[0].historyId === "user-1";
      });
      expect(replaced).toBe(true);
    });

    /**
     * Leave live bash output from a first (history-less) attempt, then end it so the
     * retry is a full replay. The output is cleared only by resetChatStateForReplay, so
     * its absence proves the reset ran.
     */
    const runFullReplayReset = async (workspaceId: string) => {
      const endFirstAttempt = createReleaseGate();
      const subscriptions = mockChatReconnectScript((attempt, signal) =>
        attempt === 1
          ? [
              caughtUpEvent(),
              Promise.resolve(),
              bashOutputEvent(workspaceId, "call-replay-probe", "partial output"),
              endFirstAttempt.wait,
            ]
          : [() => waitForAbortSignal(signal)]
      );
      expect(
        await waitUntil(
          () => store.getBashToolLiveOutput(workspaceId, "call-replay-probe") !== null
        )
      ).toBe(true);
      endFirstAttempt.release();
      expect(await waitUntil(() => subscriptions() === 2)).toBe(true);
      await tick(0);
      expect(store.getBashToolLiveOutput(workspaceId, "call-replay-probe")).toBeNull();
      mockChatScript([], { keepOpen: true });
    };

    it("carries a creation card without marking a pending stream", async () => {
      const workspaceId = "workspace-goal-creation-card";

      createAndAddWorkspace(store, workspaceId);
      store.markPendingCreationInit(workspaceId, {
        workspaceName: "dark-mode",
        nameGenerated: true,
        kind: undefined,
        hookPath: "/project",
        timestamp: 1,
      });
      await runFullReplayReset(workspaceId);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.isStreamStarting).toBe(false);
      expect(state.messages.map((message) => message.type)).toEqual(["workspace-init"]);
    });

    it("keeps the creation card when the first send fails before init-start arrives", () => {
      const workspaceId = "workspace-first-send-failed";

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(
        workspaceId,
        "openai:gpt-4o-mini",
        { content: "Build the thing", timestamp: 1 },
        {
          workspaceName: "dark-mode",
          nameGenerated: true,
          kind: undefined,
          hookPath: "/project",
          timestamp: 1,
        }
      );
      expect(store.getWorkspaceState(workspaceId).messages.map((m) => m.type)).toEqual([
        "user",
        "workspace-init",
      ]);

      // The failure drops the prompt and the startup barrier; init is still running, so the
      // card stays as the workspace's only provisioning status.
      store.clearPendingInitialSendState(workspaceId);
      const state = store.getWorkspaceState(workspaceId);
      expect(state.isStreamStarting).toBe(false);
      expect(state.messages.map((m) => m.type)).toEqual(["workspace-init"]);
    });

    it("preserves optimistic startup across full replay resets", async () => {
      const workspaceId = "workspace-full-replay-pending-start";
      const requestedModel = "openai:gpt-4o-mini";

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, requestedModel);
      await runFullReplayReset(workspaceId);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.isStreamStarting).toBe(true);
      expect(state.pendingStreamModel).toBe(requestedModel);
    });
  });

  it("tracks which workspace currently has the active onChat subscription", async () => {
    createAndAddWorkspace(store, "workspace-1", {}, false);
    createAndAddWorkspace(store, "workspace-2", {}, false);

    expect(store.isOnChatSubscriptionActive("workspace-1")).toBe(false);
    expect(store.isOnChatSubscriptionActive("workspace-2")).toBe(false);

    store.setActiveWorkspaceId("workspace-1");
    await tick(0);
    expect(store.isOnChatSubscriptionActive("workspace-1")).toBe(true);
    expect(store.isOnChatSubscriptionActive("workspace-2")).toBe(false);

    store.setActiveWorkspaceId("workspace-2");
    await tick(0);
    expect(store.isOnChatSubscriptionActive("workspace-1")).toBe(false);
    expect(store.isOnChatSubscriptionActive("workspace-2")).toBe(true);

    store.setActiveWorkspaceId(null);
    expect(store.isOnChatSubscriptionActive("workspace-1")).toBe(false);
    expect(store.isOnChatSubscriptionActive("workspace-2")).toBe(false);
  });

  // The /side chat tab renders a second live transcript next to the routed chat.
  describe("pinned workspace subscription", () => {
    const onChatSignals = (workspaceId: string) =>
      mockOnChat.mock.calls
        .filter(([input]) => input?.workspaceId === workspaceId)
        .map(([, options]) => options?.signal);

    beforeEach(() => {
      mockChatScript([], { keepOpen: true });
    });

    it("keeps two side panes live alongside the routed chat and releases only the closed pane", async () => {
      createAndAddWorkspace(store, "main");
      createAndAddWorkspace(store, "side-a", {}, false);
      createAndAddWorkspace(store, "side-b", {}, false);
      const releaseA = store.acquirePinnedWorkspace("side-a");
      const releaseB = store.acquirePinnedWorkspace("side-b");
      await tick(0);
      for (const id of ["main", "side-a", "side-b"]) {
        expect(store.isOnChatSubscriptionActive(id)).toBe(true);
        expect(onChatSignals(id)).toHaveLength(1);
        expect(onChatSignals(id)[0]?.aborted).toBe(false);
      }

      // Switching the routed chat must not restart either side chat's replay.
      createAndAddWorkspace(store, "other");
      await tick(0);
      expect(onChatSignals("main")[0]?.aborted).toBe(true);
      for (const id of ["side-a", "side-b"]) {
        expect(onChatSignals(id)).toHaveLength(1);
        expect(onChatSignals(id)[0]?.aborted).toBe(false);
      }

      // Close the last-mounted pane first: the older pane must keep its subscription.
      releaseB();
      expect(onChatSignals("side-b")[0]?.aborted).toBe(true);
      expect(store.isOnChatSubscriptionActive("side-b")).toBe(false);
      expect(store.isOnChatSubscriptionActive("side-a")).toBe(true);
      expect(onChatSignals("side-a")[0]?.aborted).toBe(false);
      expect(store.isOnChatSubscriptionActive("other")).toBe(true);
      expect(onChatSignals("other")[0]?.aborted).toBe(false);
      releaseA();
      expect(store.isOnChatSubscriptionActive("side-a")).toBe(false);
    });

    it("subscribes once when the pinned workspace is also active", async () => {
      createAndAddWorkspace(store, "main");
      const release = store.acquirePinnedWorkspace("main");
      await tick(0);
      expect(onChatSignals("main")).toHaveLength(1);

      // Unpinning keeps the routed chat's loop; deactivating while pinned keeps it too.
      release();
      const releaseAgain = store.acquirePinnedWorkspace("main");
      store.setActiveWorkspaceId(null);
      await tick(0);
      expect(onChatSignals("main")).toHaveLength(1);
      expect(onChatSignals("main")[0]?.aborted).toBe(false);
      expect(store.isOnChatSubscriptionActive("main")).toBe(true);
      releaseAgain();
      expect(onChatSignals("main")[0]?.aborted).toBe(true);
    });

    it("releases duplicate owners independently and ignores repeated cleanup", async () => {
      createAndAddWorkspace(store, "side", {}, false);
      const releaseFirst = store.acquirePinnedWorkspace("side");
      const releaseSecond = store.acquirePinnedWorkspace("side");
      await tick(0);
      expect(onChatSignals("side")).toHaveLength(1);
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(1);

      releaseFirst();
      releaseFirst();
      expect(store.isOnChatSubscriptionActive("side")).toBe(true);
      expect(onChatSignals("side")[0]?.aborted).toBe(false);
      releaseSecond();
      expect(store.isOnChatSubscriptionActive("side")).toBe(false);
      expect(onChatSignals("side")[0]?.aborted).toBe(true);

      const releaseNew = store.acquirePinnedWorkspace("side");
      await tick(0);
      releaseSecond();
      expect(store.isOnChatSubscriptionActive("side")).toBe(true);
      expect(onChatSignals("side")[1]?.aborted).toBe(false);
      releaseNew();
      expect(onChatSignals("side")[1]?.aborted).toBe(true);
    });

    it("aborts all pins on disposal without letting old cleanup release later owners", async () => {
      createAndAddWorkspace(store, "main");
      createAndAddWorkspace(store, "side-a", {}, false);
      createAndAddWorkspace(store, "side-b", {}, false);
      const releaseA = store.acquirePinnedWorkspace("side-a");
      const releaseB = store.acquirePinnedWorkspace("side-b");
      await tick(0);
      store.dispose();
      for (const id of ["main", "side-a", "side-b"]) {
        expect(onChatSignals(id)[0]?.aborted).toBe(true);
        expect(store.isOnChatSubscriptionActive(id)).toBe(false);
      }

      createAndAddWorkspace(store, "side-a", {}, false);
      const releaseNew = store.acquirePinnedWorkspace("side-a");
      releaseA();
      releaseB();
      expect(store.isOnChatSubscriptionActive("side-a")).toBe(true);
      expect(store.isOnChatSubscriptionActive("side-b")).toBe(false);
      releaseNew();
      expect(store.isOnChatSubscriptionActive("side-a")).toBe(false);
    });

    it("delivers independent live events to two pinned transcripts", async () => {
      const streams = new Map([
        ["side-a", createControllableAsyncIterable<WorkspaceChatMessage>()],
        ["side-b", createControllableAsyncIterable<WorkspaceChatMessage>()],
      ]);
      mockOnChat.mockImplementation(async function* (input, options) {
        const stream = streams.get(input?.workspaceId ?? "");
        if (!stream) {
          await waitForAbortSignal(options?.signal);
          return;
        }
        options?.signal?.addEventListener("abort", () => stream.close(), { once: true });
        yield* stream.iterable;
      });
      createAndAddWorkspace(store, "main");
      for (const [id, stream] of streams) {
        createAndAddWorkspace(store, id, {}, false);
        store.acquirePinnedWorkspace(id);
        stream.push(caughtUpEvent());
      }
      expect(
        await waitUntil(() =>
          [...streams.keys()].every((id) => store.getWorkspaceState(id).isTranscriptCaughtUp)
        )
      ).toBe(true);

      for (const [id, stream] of streams) {
        stream.push(streamStartEvent(id, `response-${id}`));
        expect(await waitUntil(() => store.getWorkspaceState(id).canInterrupt)).toBe(true);
        if (id === "side-a") {
          expect(store.getWorkspaceState("side-b").canInterrupt).toBe(false);
        }
      }
      expect(store.getWorkspaceState("side-a").canInterrupt).toBe(true);
      expect(store.getWorkspaceState("side-b").canInterrupt).toBe(true);
    });

    it("starts late-registered pins and invalidates their owners on removal", async () => {
      const releaseOld = store.acquirePinnedWorkspace("late-side");
      await tick(0);
      expect(onChatSignals("late-side")).toHaveLength(0);

      createAndAddWorkspace(store, "late-side", {}, false);
      await tick(0);
      expect(onChatSignals("late-side")).toHaveLength(1);
      expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "late-side" });

      store.removeWorkspace("late-side");
      expect(onChatSignals("late-side")[0]?.aborted).toBe(true);
      expect(store.isOnChatSubscriptionActive("late-side")).toBe(false);

      // A re-registered workspace with the same id is not silently re-pinned.
      createAndAddWorkspace(store, "late-side", {}, false);
      await tick(0);
      expect(onChatSignals("late-side")).toHaveLength(1);

      const releaseNew = store.acquirePinnedWorkspace("late-side");
      await tick(0);
      // Cleanup from the removed incarnation must not steal a new owner's subscription.
      releaseOld();
      expect(store.isOnChatSubscriptionActive("late-side")).toBe(true);
      expect(onChatSignals("late-side")[1]?.aborted).toBe(false);
      releaseNew();
      expect(onChatSignals("late-side")[1]?.aborted).toBe(true);
    });

    it("trusts the caught-up aggregator over activity snapshots for the pinned workspace", async () => {
      mockActivityList.mockResolvedValue({ side: createActivitySnapshot(10, { streaming: true }) });
      mockActivitySubscribe.mockImplementation(idleActivitySubscription);
      mockChatStreamFor("side", () => [
        createHistoryMessageEvent("history-1", 1),
        fullCaughtUpEvent(),
      ]);
      recreateStore();
      createAndAddWorkspace(store, "main");
      createAndAddWorkspace(store, "side", {}, false);

      // Unsubscribed: the activity snapshot's streaming flag is the only signal.
      expect(await waitUntil(() => store.getWorkspaceState("side").canInterrupt)).toBe(true);

      store.acquirePinnedWorkspace("side");
      expect(await waitUntil(() => store.getWorkspaceState("side").isTranscriptCaughtUp)).toBe(
        true
      );
      const state = store.getWorkspaceState("side");
      expect(state.messages).toHaveLength(1);
      expect(state.canInterrupt).toBe(false);
    });
  });

  describe("stale cached transcript", () => {
    const workspaceId = "stale-transcript-workspace";
    const otherWorkspaceId = "stale-transcript-other";
    const baseRecency = new Date("2024-02-01T00:00:00.000Z").getTime();
    const idleSnapshot = createActivitySnapshot(baseRecency, {
      streaming: false,
      streamingGeneration: 1,
    });

    type ChatAttempt = ControllableAsyncIterable<WorkspaceChatMessage>;
    let chatAttempts: Array<{ workspaceId: string; mode: unknown; events: ChatAttempt }>;
    let activityEvents: ControllableAsyncIterable<WorkspaceActivityEvent>;

    const attemptsFor = (id: string) =>
      chatAttempts.filter((attempt) => attempt.workspaceId === id);
    /** Wait for the n-th (1-based) onChat attempt for a workspace and return its event sink. */
    const chatAttempt = async (id: string, ordinal: number): Promise<ChatAttempt> => {
      expect(await waitUntil(() => attemptsFor(id).length >= ordinal)).toBe(true);
      return attemptsFor(id)[ordinal - 1].events;
    };
    const pushActivity = (id: string, activity: WorkspaceActivitySnapshot) =>
      activityEvents.push({ type: "activity", workspaceId: id, activity });
    const state = () => store.getWorkspaceState(workspaceId);
    /**
     * Hold the next onChat call before its iterator opens: the workspace is selected but no
     * chat events can flow yet, so nothing in flight covers that window. `reached` resolves
     * when the held call arrives; `release` lets the subscription open.
     */
    const holdNextOnChatOpen = (): { release: () => void; reached: Promise<void> } => {
      let release: () => void = () => undefined;
      let markReached: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        markReached = resolve;
      });
      const base = mockOnChat.getMockImplementation();
      if (!base) throw new Error("mockOnChat has no implementation to hold");
      mockOnChat.mockImplementationOnce(((...args: Parameters<typeof base>) => {
        markReached();
        return opened.then(() => base(...args));
      }) as unknown as typeof base);
      return { release, reached };
    };

    beforeEach(() => {
      chatAttempts = [];
      mockOnChat.mockImplementation(async function* (input, options) {
        const events = createControllableAsyncIterable<WorkspaceChatMessage>();
        chatAttempts.push({ workspaceId: input?.workspaceId ?? "", mode: input?.mode, events });
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
      activityEvents = createControllableAsyncIterable<WorkspaceActivityEvent>();
      mockActivitySubscribe.mockImplementation(async function* (_input, options) {
        const events = activityEvents;
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
      mockActivityList.mockResolvedValue({ [workspaceId]: idleSnapshot });
      recreateStore();
    });

    afterEach(() => {
      mockChatScript([], { keepOpen: true });
      mockActivitySubscribe.mockImplementation(idleActivitySubscription);
    });

    /** Register both workspaces and hydrate one cached row into the target via a full replay. */
    async function hydrateCachedRow(): Promise<void> {
      createAndAddWorkspace(store, workspaceId);
      createAndAddWorkspace(store, otherWorkspaceId, {}, false);
      const attempt = await chatAttempt(workspaceId, 1);
      attempt.push(createHistoryMessageEvent("history-1", 1));
      attempt.push(fullCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(state().messages).toHaveLength(1);
      expect(state().isTranscriptStale).toBe(false);
    }

    /** Re-activate the target and assert the since replay is hydrating over the cached row. */
    async function revisit(ordinal: number): Promise<ChatAttempt> {
      store.setActiveWorkspaceId(workspaceId);
      const attempt = await chatAttempt(workspaceId, ordinal);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().isTranscriptCaughtUp).toBe(false);
      expect(state().messages.length).toBeGreaterThan(0);
      return attempt;
    }

    async function finishSinceReplay(attempt: ChatAttempt): Promise<void> {
      attempt.push(createHistoryMessageEvent("history-1", 1));
      attempt.push(sinceCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(state().isHydratingTranscript).toBe(false);
      expect(state().isTranscriptStale).toBe(false);
      expect(state().isIncrementalCatchUp).toBe(false);
      expect(state().messages).toHaveLength(1);
    }

    it.each([
      ["streaming flips", { ...idleSnapshot, streaming: true }],
      ["streamingGeneration advances", { ...idleSnapshot, streamingGeneration: 2 }],
      ["recency advances", { ...idleSnapshot, recency: baseRecency + 1 }],
    ])(
      "marks cached rows stale after background activity (%s) and keeps them painted until since caught-up",
      async (_change, snapshot) => {
        await hydrateCachedRow();

        store.setActiveWorkspaceId(otherWorkspaceId);
        pushActivity(workspaceId, snapshot);
        await tick(0);

        const attempt = await revisit(2);
        expect(attemptsFor(workspaceId)[1].mode).toMatchObject({ type: "since" });
        expect(state().isTranscriptStale).toBe(true);
        // The since replay only appends after the server-verified cursor, so the stale rows
        // stay painted (dock shimmer) instead of hiding behind the skeleton.
        expect(state().isIncrementalCatchUp).toBe(true);
        await finishSinceReplay(attempt);
      }
    );

    it("keeps unchanged cached rows trustworthy across a revisit", async () => {
      await hydrateCachedRow();

      store.setActiveWorkspaceId(otherWorkspaceId);
      // A re-delivered identical snapshot is not new transcript content.
      pushActivity(workspaceId, { ...idleSnapshot });
      await tick(0);

      await revisit(2);
      expect(state().isTranscriptStale).toBe(false);
    });

    it("ignores the active workspace's own activity updates", async () => {
      await hydrateCachedRow();

      // Live activity for the subscribed workspace arrives alongside onChat, which
      // already carries the content; only unsubscribed deliveries are missing rows.
      pushActivity(workspaceId, { ...idleSnapshot, recency: baseRecency + 5 });
      await tick(0);
      expect(state().isTranscriptStale).toBe(false);

      store.setActiveWorkspaceId(otherWorkspaceId);
      await revisit(2);
      expect(state().isTranscriptStale).toBe(false);
    });

    it("marks cached rows stale when leaving during an interruptible aggregator stream", async () => {
      await hydrateCachedRow();
      const attempt = attemptsFor(workspaceId)[0].events;
      attempt.push(streamStartEvent(workspaceId, "live-stream", { historySequence: 2 }));
      expect(await waitUntil(() => state().canInterrupt)).toBe(true);
      expect(state().isTranscriptStale).toBe(false);

      // No activity event arrives while away; the switch itself must record the gap.
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      await revisit(2);
      expect(state().isTranscriptStale).toBe(true);
    });

    it("keeps cached rows trustworthy when completion snapshots for a finished stream lag the switch", async () => {
      await hydrateCachedRow();
      const attempt = attemptsFor(workspaceId)[0].events;
      // The backend publishes streaming=true alongside stream-start, then the stream ends over
      // onChat; the completion recency (still streaming) and the streaming=false update are
      // published asynchronously afterwards.
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      attempt.push(streamStartEvent(workspaceId, "live-stream", { historySequence: 2 }));
      expect(await waitUntil(() => state().canInterrupt)).toBe(true);
      attempt.push(streamEndEvent(workspaceId, "live-stream"));
      expect(await waitUntil(() => !state().canInterrupt)).toBe(true);
      expect(state().isTranscriptStale).toBe(false);

      // Leave right after stream-end, before either completion snapshot arrives.
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      pushActivity(workspaceId, {
        ...idleSnapshot,
        streaming: true,
        streamingGeneration: 2,
        recency: baseRecency + 1,
      });
      await tick(0);
      pushActivity(workspaceId, {
        ...idleSnapshot,
        streaming: false,
        streamingGeneration: 2,
        recency: baseRecency + 1,
      });
      await tick(0);

      // The aggregator already holds that stream's end; nothing is missing from the cache.
      await revisit(2);
      expect(state().isTranscriptStale).toBe(false);
    });

    /** Displayed rows as history ids, in display order. */
    const displayedHistoryIds = () =>
      state().messages.map((message) => ("historyId" in message ? message.historyId : message.id));

    /** Leave with background activity so the revisit hydrates over stale cached rows. */
    async function leaveWithBackgroundActivity(): Promise<void> {
      store.setActiveWorkspaceId(otherWorkspaceId);
      pushActivity(workspaceId, { ...idleSnapshot, recency: baseRecency + 1 });
      await tick(0);
    }

    it("hides stale cached rows when the revisit has no history cursor (full replay)", async () => {
      createAndAddWorkspace(store, workspaceId);
      createAndAddWorkspace(store, otherWorkspaceId, {}, false);
      const first = await chatAttempt(workspaceId, 1);
      first.push(createHistoryMessageEvent("history-1", 1));
      // A caught-up without a cursor leaves nothing to reconnect from.
      first.push(caughtUpEvent({ replay: "full" }));
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      await leaveWithBackgroundActivity();

      const hold = holdNextOnChatOpen();
      store.setActiveWorkspaceId(workspaceId);
      await hold.reached;
      await tick(0);
      expect(state().messages).toHaveLength(1);
      expect(state().isTranscriptStale).toBe(true);
      expect(state().isIncrementalCatchUp).toBe(false);

      hold.release();
      const attempt = await chatAttempt(workspaceId, 2);
      expect(attemptsFor(workspaceId)[1].mode).toBeUndefined();
      // The full replay rebuilds the transcript from scratch.
      expect(await waitUntil(() => state().messages.length === 0)).toBe(true);
      expect(state().isIncrementalCatchUp).toBe(false);
      attempt.push(createHistoryMessageEvent("history-1", 1));
      attempt.push(createHistoryMessageEvent("history-2", 2));
      attempt.push(fullCaughtUpEvent(2));
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(displayedHistoryIds()).toEqual(["history-1", "history-2"]);
    });

    it("swaps painted stale rows for the replayed rows when the server downgrades since to full", async () => {
      await hydrateCachedRow();
      await leaveWithBackgroundActivity();
      const attempt = await revisit(2);
      expect(state().isIncrementalCatchUp).toBe(true);

      // Prior history changed while away (fingerprint mismatch): the server answers the since
      // request with the whole history. The cached row stays painted until caught-up.
      attempt.push(createUserMessageEvent("edited-1", "edited", 1, 1));
      attempt.push(createHistoryMessageEvent("history-2", 2));
      await tick(0);
      expect(displayedHistoryIds()).toEqual(["history-1"]);
      attempt.push(
        caughtUpEvent({
          replay: "full",
          downgradeReason: "fingerprint-mismatch",
          cursor: { history: { messageId: "history-2", historySequence: 2 } },
        })
      );
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);

      expect(displayedHistoryIds()).toEqual(["edited-1", "history-2"]);
      expect(state().isTranscriptStale).toBe(false);
      expect(state().isIncrementalCatchUp).toBe(false);
    });

    it("falls back to a full replay behind the skeleton after a since caught-up without an anchor", async () => {
      await hydrateCachedRow();
      await leaveWithBackgroundActivity();
      const attempt = await revisit(2);
      expect(state().isIncrementalCatchUp).toBe(true);
      await finishSinceReplay(attempt);

      // A second since caught-up on the same attempt has no anchor left to reconcile against,
      // so the store drops its cursor and resubscribes with a full replay.
      const hold = holdNextOnChatOpen();
      attempt.push(sinceCaughtUpEvent());
      await hold.reached;
      await tick(0);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().isIncrementalCatchUp).toBe(false);

      hold.release();
      const retry = await chatAttempt(workspaceId, 3);
      expect(attemptsFor(workspaceId)[2].mode).toBeUndefined();
      expect(await waitUntil(() => state().messages.length === 0)).toBe(true);
      expect(state().isIncrementalCatchUp).toBe(false);
      retry.push(createHistoryMessageEvent("history-1", 1));
      retry.push(fullCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(displayedHistoryIds()).toEqual(["history-1"]);
    });

    describe("cached in-flight partial", () => {
      const streamId = "live-stream";

      /** Build a partial assistant row over the cached history, then leave mid-stream. */
      async function leaveMidStream(): Promise<ChatAttempt> {
        await hydrateCachedRow();
        const live = attemptsFor(workspaceId)[0].events;
        live.push(
          streamStartEvent(workspaceId, streamId, { historySequence: 2, startTime: 2_000 })
        );
        live.push({
          type: "stream-delta",
          workspaceId,
          messageId: streamId,
          delta: "hello ",
          tokens: 1,
          timestamp: 2_100,
        });
        expect(
          await waitUntil(() => store.getAggregator(workspaceId)!.getMessagePartCount(streamId) > 0)
        ).toBe(true);

        store.setActiveWorkspaceId(otherWorkspaceId);
        await tick(0);
        const attempt = await revisit(2);
        expect(attemptsFor(workspaceId)[1].mode).toMatchObject({
          type: "since",
          cursor: { stream: { messageId: streamId } },
        });
        expect(state().isTranscriptStale).toBe(true);
        expect(state().isIncrementalCatchUp).toBe(true);
        expect(displayedHistoryIds()).toEqual(["history-1", streamId]);
        return attempt;
      }

      const streamRows = () =>
        state().messages.filter(
          (message) => message.type === "assistant" && message.historyId === streamId
        );

      const finalizedRow = (): WorkspaceChatMessage => ({
        type: "message",
        id: streamId,
        role: "assistant",
        parts: [{ type: "text", text: "hello world" }],
        metadata: { historySequence: 2, timestamp: 2_500, model: TEST_MODEL },
      });

      it("replaces the partial with the finalized row when the stream finished while away", async () => {
        const attempt = await leaveMidStream();
        attempt.push(createHistoryMessageEvent("history-1", 1));
        attempt.push(finalizedRow());
        attempt.push(sinceCaughtUpEvent(2, streamId));
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);

        expect(displayedHistoryIds()).toEqual(["history-1", streamId]);
        expect(streamRows()).toMatchObject([{ content: "hello world", isStreaming: false }]);
        expect(state().canInterrupt).toBe(false);
      });

      it("appends the missed deltas to the partial when the same stream is still running", async () => {
        const attempt = await leaveMidStream();
        attempt.push(createHistoryMessageEvent("history-1", 1));
        attempt.push(
          streamStartEvent(workspaceId, streamId, {
            historySequence: 2,
            startTime: 2_000,
            replay: true,
          })
        );
        attempt.push({
          type: "stream-delta",
          workspaceId,
          messageId: streamId,
          delta: "world",
          tokens: 1,
          timestamp: 2_200,
          replay: true,
        });
        attempt.push(
          sinceCaughtUpEvent(1, "history-1", { messageId: streamId, lastTimestamp: 2_200 })
        );
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);

        expect(displayedHistoryIds()).toEqual(["history-1", streamId]);
        expect(streamRows()).toMatchObject([{ content: "hello world", isStreaming: true }]);
        expect(state().canInterrupt).toBe(true);
      });

      // StreamManager writes the finalized row to chat.jsonl (and deletes partial.json) before
      // it leaves the STREAMING state and emits stream-end. A replay that lands in that window
      // sends the finalized row AND replays the stream (stream-start plus the parts after the
      // stream cursor), then the live stream-end. #4505 UAT: the reply's tail showed twice.
      const replayedStream = (deltas: Array<[text: string, timestamp: number]>) => [
        streamStartEvent(workspaceId, streamId, {
          historySequence: 2,
          startTime: 2_000,
          replay: true,
        }),
        ...deltas.map(
          ([delta, timestamp]): WorkspaceChatMessage => ({
            type: "stream-delta",
            workspaceId,
            messageId: streamId,
            delta,
            tokens: 1,
            timestamp,
            replay: true,
          })
        ),
        streamEndEvent(workspaceId, streamId, {
          metadata: { model: TEST_MODEL, historySequence: 2, timestamp: 2_500 },
          parts: [{ type: "text", text: "hello world" }],
        }),
      ];

      it("shows the reply once when the since replay races the stream's finalization", async () => {
        const attempt = await leaveMidStream();
        attempt.push(createHistoryMessageEvent("history-1", 1));
        attempt.push(finalizedRow());
        // The stream cursor applied: only the delta after it is replayed.
        for (const event of replayedStream([["world", 2_200]])) attempt.push(event);
        attempt.push(sinceCaughtUpEvent(2, streamId));
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);

        expect(displayedHistoryIds()).toEqual(["history-1", streamId]);
        expect(streamRows()).toMatchObject([{ content: "hello world", isStreaming: false }]);
      });

      it("shows the reply once when a full replay races the stream's finalization", async () => {
        const attempt = await leaveMidStream();
        // The server downgrades the since request to a full replay, which applies no stream
        // cursor: every part is replayed after the finalized row.
        attempt.push(createHistoryMessageEvent("history-1", 1));
        attempt.push(finalizedRow());
        for (const event of replayedStream([
          ["hello ", 2_100],
          ["world", 2_200],
        ])) {
          attempt.push(event);
        }
        attempt.push(fullCaughtUpEvent(2, streamId));
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);

        expect(displayedHistoryIds()).toEqual(["history-1", streamId]);
        expect(streamRows()).toMatchObject([{ content: "hello world", isStreaming: false }]);
      });
    });

    /** Swap in a store with a short stale-skeleton deadline and a fresh activity feed. */
    async function useShortDeadlineStore(): Promise<void> {
      // Disposing the default store closes its activity feed; give the replacement a fresh
      // one before it subscribes.
      activityEvents = createControllableAsyncIterable<WorkspaceActivityEvent>();
      recreateStore(undefined, { staleTranscriptSkeletonTimeoutMs: 150 });
      await tick(0);
    }

    it("marks cached rows stale when activity moves before the onChat iterator is open", async () => {
      await hydrateCachedRow();
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);

      // Hold the next subscribe attempt before its iterator opens: the workspace is selected
      // but no chat events can flow yet, so this stream is not covered by any replay in flight.
      const hold = holdNextOnChatOpen();
      store.setActiveWorkspaceId(workspaceId);
      await hold.reached;
      await tick(0);
      expect(state().isHydratingTranscript).toBe(true);
      expect(attemptsFor(workspaceId)).toHaveLength(1);
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      await tick(0);
      expect(state().isTranscriptStale).toBe(true);

      hold.release();
      const attempt = await chatAttempt(workspaceId, 2);
      expect(state().isTranscriptStale).toBe(true);
      await finishSinceReplay(attempt);
    });

    it("treats the first activity snapshot as a baseline unless a stream is in flight", async () => {
      // Round-trip the target through a full replay before any activity is known for it.
      mockActivityList.mockResolvedValue({});
      recreateStore();
      activityEvents = createControllableAsyncIterable<WorkspaceActivityEvent>();
      await hydrateCachedRow();
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);

      // A late idle snapshot with no earlier value proves nothing arrived while unsubscribed.
      pushActivity(workspaceId, { ...idleSnapshot });
      await tick(0);
      await revisit(2);
      expect(state().isTranscriptStale).toBe(false);
    });

    it("marks cached rows stale on a first snapshot that reports an in-flight stream", async () => {
      mockActivityList.mockResolvedValue({});
      recreateStore();
      activityEvents = createControllableAsyncIterable<WorkspaceActivityEvent>();
      await hydrateCachedRow();
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);

      // A detached aggregator cannot hold a stream that is running now.
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true });
      await tick(0);
      await revisit(2);
      expect(state().isTranscriptStale).toBe(true);
    });

    it("keeps a cached init-only transcript painted on revisit but not during a cold full replay", async () => {
      createAndAddWorkspace(store, workspaceId);
      createAndAddWorkspace(store, otherWorkspaceId, {}, false);
      const attempt = await chatAttempt(workspaceId, 1);
      const initStart: WorkspaceChatMessage = {
        type: "init-start",
        hookPath: "/project/.xum/init",
        timestamp: 1_000,
        replay: true,
      };
      const initEnd: WorkspaceChatMessage = {
        type: "init-end",
        exitCode: 0,
        timestamp: 1_001,
        replay: true,
      };

      // Cold open (full replay): the replayed card lands before history and is applied
      // immediately, but it is the only row of a transcript still being rebuilt.
      attempt.push(initStart);
      attempt.push(initEnd);
      expect(await waitUntil(() => state().messages.some((m) => m.type === "workspace-init"))).toBe(
        true
      );
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().isTranscriptStale).toBe(true);
      attempt.push(fullCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(state().isTranscriptStale).toBe(false);
      expect(state().messages).toHaveLength(1);

      // Revisit (since replay): the same cached card is authoritative and paints immediately.
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      const revisitAttempt = await revisit(2);
      expect(state().isTranscriptStale).toBe(false);
      revisitAttempt.push(initStart);
      revisitAttempt.push(initEnd);
      await tick(0);
      expect(state().isTranscriptStale).toBe(false);
      revisitAttempt.push(sinceCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
    });

    it("keeps a replayed init card partial while a failed full replay retries", async () => {
      createAndAddWorkspace(store, workspaceId);
      const attempt = await chatAttempt(workspaceId, 1);
      attempt.push({
        type: "init-start",
        hookPath: "/project/.xum/init",
        timestamp: 1_000,
        replay: true,
      });
      attempt.push({ type: "init-end", exitCode: 0, timestamp: 1_001, replay: true });
      expect(await waitUntil(() => state().messages.some((m) => m.type === "workspace-init"))).toBe(
        true
      );
      expect(state().isTranscriptStale).toBe(true);

      // The attempt dies before caught-up: the lone card must not surface during backoff.
      // Hold the retry before its iterator opens so the post-failure state can be observed.
      const hold = holdNextOnChatOpen();
      attempt.close();
      await hold.reached;
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().messages.some((m) => m.type === "workspace-init")).toBe(true);
      expect(state().isTranscriptStale).toBe(true);
      hold.release();
    });

    it("keeps the stale skeleton deadline running across quick subscribe retries", async () => {
      await useShortDeadlineStore();
      await hydrateCachedRow();

      store.setActiveWorkspaceId(otherWorkspaceId);
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      await tick(0);

      const attempt = await revisit(2);
      expect(state().isTranscriptStale).toBe(true);
      // The attempt dies before the bound elapses; the retry must not restart the clock.
      attempt.close();
      expect(await waitUntil(() => !state().isTranscriptStale, 1_000)).toBe(true);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().messages).toHaveLength(1);
    });

    it("counts the stale skeleton bound from when the cache becomes stale, not from subscribe", async () => {
      await useShortDeadlineStore();
      await hydrateCachedRow();
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);

      // Trustworthy cache, hung subscribe: no bound should be running yet.
      const hold = holdNextOnChatOpen();
      store.setActiveWorkspaceId(workspaceId);
      await hold.reached;
      await tick(200);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().isTranscriptStale).toBe(false);

      // Content arrives while the attempt hangs: the skeleton must appear and stay for a
      // full bound instead of being suppressed by an already-expired timer.
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      await tick(0);
      expect(state().isTranscriptStale).toBe(true);
      await tick(60);
      expect(state().isTranscriptStale).toBe(true);
      expect(await waitUntil(() => !state().isTranscriptStale)).toBe(true);
      expect(state().isHydratingTranscript).toBe(true);
      hold.release();
    });

    it("marks the cache stale when a since replay is dropped after buffering rows", async () => {
      await hydrateCachedRow();
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      const attempt = await revisit(2);
      expect(state().isTranscriptStale).toBe(false);

      // The attempt sees a new row but dies before caught-up: the cache is now known to be
      // behind, so the retry must hydrate behind the skeleton.
      attempt.push(createHistoryMessageEvent("history-2", 2));
      await tick(0);
      const hold = holdNextOnChatOpen();
      attempt.close();
      await hold.reached;
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().messages).toHaveLength(1);
      expect(state().isTranscriptStale).toBe(true);
      hold.release();
    });

    it("releases the stale skeleton after the deadline when the replay never lands", async () => {
      await useShortDeadlineStore();
      await hydrateCachedRow();

      store.setActiveWorkspaceId(otherWorkspaceId);
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      await tick(0);

      // The since replay hangs: the skeleton must give way to the cached rows plus the
      // dock shimmer instead of hiding a readable conversation forever.
      const attempt = await revisit(2);
      expect(state().isTranscriptStale).toBe(true);
      expect(await waitUntil(() => !state().isTranscriptStale)).toBe(true);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().messages).toHaveLength(1);

      await finishSinceReplay(attempt);
    });

    it("marks cached rows stale when leaving before a replay catches up", async () => {
      await hydrateCachedRow();

      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      await revisit(2);
      expect(state().isTranscriptStale).toBe(false);

      // Leave mid-hydration: the pending since replay never lands in the aggregator.
      store.setActiveWorkspaceId(otherWorkspaceId);
      await tick(0);
      const attempt = await revisit(3);
      expect(state().isTranscriptStale).toBe(true);
      await finishSinceReplay(attempt);
    });

    it("never reports an empty transcript as stale", async () => {
      createAndAddWorkspace(store, otherWorkspaceId);
      createAndAddWorkspace(store, workspaceId, {}, false);
      await chatAttempt(otherWorkspaceId, 1);

      // Startup-style activity for a workspace that has never hydrated.
      pushActivity(workspaceId, { ...idleSnapshot, streaming: true, streamingGeneration: 2 });
      await tick(0);

      store.setActiveWorkspaceId(workspaceId);
      expect(state().isHydratingTranscript).toBe(true);
      expect(state().messages).toHaveLength(0);
      expect(state().isTranscriptStale).toBe(false);

      // The full replay resets transient state; the skeleton path stays the empty-rows one.
      const attempt = await chatAttempt(workspaceId, 1);
      expect(state().isTranscriptStale).toBe(false);
      attempt.push(createHistoryMessageEvent("history-1", 1));
      attempt.push(fullCaughtUpEvent());
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(state().isTranscriptStale).toBe(false);
    });

    describe("failed history replay", () => {
      const failedCaughtUpEvent = (): WorkspaceChatMessage =>
        caughtUpEvent({ replay: "full", historyReplayStatus: "failed" });

      it("keeps cached rows and cursor, applies the queue snapshot, stays blocked and retries", async () => {
        await hydrateCachedRow();
        const cursorBefore = store.getAggregator(workspaceId)!.getOnChatCursor();
        expect(cursorBefore?.history).toBeDefined();
        store.setActiveWorkspaceId(otherWorkspaceId);
        await tick(0);
        const attempt = await revisit(2);

        // The server sends a queue snapshot and a failed caught-up; a row it managed to emit
        // before failing must not replace the cached view.
        attempt.push(createHistoryMessageEvent("history-99", 99));
        attempt.push(queuedFollowUpEvent(workspaceId, "queued during outage"));
        attempt.push(failedCaughtUpEvent());
        expect(await waitUntil(() => state().transcriptReplayFailed)).toBe(true);
        expect(state().isTranscriptCaughtUp).toBe(false);
        expect(state().isHydratingTranscript).toBe(true);
        expect(state().messages.map((message) => message.id)).toEqual(["history-1"]);
        expect(store.getAggregator(workspaceId)!.getOnChatCursor()).toEqual(cursorBefore);
        expect(state().queuedMessage?.content).toBe("queued during outage");

        // The attempt is aborted so the loop retries with backoff; the next complete replay
        // clears the banner and opens the barrier.
        const retry = await chatAttempt(workspaceId, 3);
        expect(state().transcriptReplayFailed).toBe(true);
        retry.push(createHistoryMessageEvent("history-1", 1));
        retry.push(createHistoryMessageEvent("history-2", 2));
        retry.push(sinceCaughtUpEvent(2));
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
        expect(state().transcriptReplayFailed).toBe(false);
        expect(state().messages.map((message) => message.id)).toEqual(["history-1", "history-2"]);
      });

      it("ignores rows from the aborted attempt that arrive after its failed caught-up", async () => {
        await hydrateCachedRow();
        store.setActiveWorkspaceId(otherWorkspaceId);
        await tick(0);
        const attempt = await revisit(2);
        attempt.push(failedCaughtUpEvent());
        expect(await waitUntil(() => state().transcriptReplayFailed)).toBe(true);
        // Late events from the aborted attempt must be dropped by the attempt-signal check.
        attempt.push(createHistoryMessageEvent("history-late", 5));
        attempt.push(fullCaughtUpEvent(5, "history-late"));
        await tick(20);
        expect(state().isTranscriptCaughtUp).toBe(false);
        expect(state().messages.map((message) => message.id)).toEqual(["history-1"]);
        const retry = await chatAttempt(workspaceId, 3);
        retry.push(createHistoryMessageEvent("history-1", 1));
        retry.push(sinceCaughtUpEvent());
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      });

      it("backs off longer after consecutive failed replays than after a complete one", async () => {
        const sleeps: number[] = [];
        const realSetTimeout = globalThis.setTimeout;
        const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
          handler: TimerHandler,
          timeout?: number,
          ...args: unknown[]
        ) => {
          // Backoff sleeps only (250 ms … 5 s); the stall watchdog arms a 10 s timer.
          if (typeof timeout === "number" && timeout >= 250 && timeout <= 5000)
            sleeps.push(timeout);
          return realSetTimeout(handler, 0, ...args);
        }) as typeof setTimeout);
        try {
          createAndAddWorkspace(store, workspaceId);
          for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
            const attempt = await chatAttempt(workspaceId, ordinal);
            attempt.push(queuedFollowUpEvent(workspaceId, `queued ${ordinal}`));
            attempt.push(failedCaughtUpEvent());
            await waitUntil(() => sleeps.length >= ordinal);
          }
          // Queue snapshots are events too, but only a complete caught-up resets the backoff.
          expect(sleeps.slice(0, 3)).toEqual([250, 500, 1000]);
        } finally {
          timeoutSpy.mockRestore();
        }
      });

      it("a live caught-up lets events flow but never opens the barrier", async () => {
        createAndAddWorkspace(store, workspaceId);
        const attempt = await chatAttempt(workspaceId, 1);
        attempt.push(caughtUpEvent({ replay: "live" }));
        await tick(10);
        expect(state().isTranscriptCaughtUp).toBe(false);
        expect(store.isWorkspaceTranscriptCaughtUp(workspaceId)).toBe(false);
        expect(state().isHydratingTranscript).toBe(false);
        // Live events are applied immediately (not buffered) after a live caught-up.
        attempt.push(createHistoryMessageEvent("history-1", 1));
        expect(await waitUntil(() => state().messages.length === 1)).toBe(true);
      });
    });

    describe("transcript refresh for fenced edits", () => {
      const row = (
        id: string,
        historySequence: number,
        text = `message-${historySequence}`,
        metadata: Partial<MuxMessage["metadata"]> = {}
      ): MuxMessage => ({
        id,
        role: "user",
        parts: [{ type: "text", text }],
        metadata: { historySequence, timestamp: historySequence, ...metadata },
      });
      const snapshotRow = (id: string, historySequence: number): MuxMessage =>
        row(id, historySequence, `snapshot-${historySequence}`, {
          synthetic: true,
          fileAtMentionSnapshot: ["/tmp/a.ts"],
        });
      const asEvent = (message: MuxMessage): WorkspaceChatMessage => ({
        type: "message",
        ...message,
      });
      const newest = (rows: MuxMessage[]) => rows[rows.length - 1];
      const failedCaughtUpEvent = (): WorkspaceChatMessage =>
        caughtUpEvent({ replay: "since", historyReplayStatus: "failed" });
      /** Resolves to the outcome, or "pending" if the request has not settled within `ms`. */
      const settledWithin = (
        request: Promise<TranscriptRefreshOutcome>,
        ms = 50
      ): Promise<TranscriptRefreshOutcome | "pending"> =>
        Promise.race([request, tick(ms).then(() => "pending" as const)]);

      /** Register both workspaces and land `rows` through a full replay (attempt 1). */
      async function hydrateRows(rows: MuxMessage[], hasOlderHistory = false): Promise<void> {
        createAndAddWorkspace(store, workspaceId);
        createAndAddWorkspace(store, otherWorkspaceId, {}, false);
        const attempt = await chatAttempt(workspaceId, 1);
        for (const message of rows) attempt.push(asEvent(message));
        const tail = newest(rows);
        attempt.push(
          caughtUpEvent({
            replay: "full",
            hasOlderHistory,
            cursor: {
              history: { messageId: tail.id, historySequence: tail.metadata!.historySequence! },
            },
          })
        );
        expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      }

      /** Land a since caught-up for `rows` on `attempt`; the anchor is the newest row. */
      function finishSince(attempt: ChatAttempt, rows: MuxMessage[]): void {
        for (const message of rows) attempt.push(asEvent(message));
        const tail = newest(rows);
        attempt.push(sinceCaughtUpEvent(tail.metadata!.historySequence, tail.id));
      }

      it("captures the shared truncation rule over committed rows, fencing the active stream by identity and ignoring rows before the range", async () => {
        const rows = [row("h1", 1), snapshotRow("snap", 2), row("h3", 3), row("h4", 4)];
        await hydrateRows(rows);
        const attempt = await chatAttempt(workspaceId, 1);
        attempt.push({
          type: "stream-start",
          workspaceId,
          messageId: "stream-5",
          historySequence: 5,
          model: TEST_MODEL,
          startTime: 5_000,
        });
        expect(
          await waitUntil(
            () => store.getAggregator(workspaceId)!.getActiveStreamMessageId() !== undefined
          )
        ).toBe(true);
        attempt.push({
          type: "stream-delta",
          workspaceId,
          messageId: "stream-5",
          delta: "streamed so far",
          tokens: 3,
          timestamp: 5_100,
        });
        expect(
          await waitUntil(
            () => store.getAggregator(workspaceId)!.getMessagePartCount("stream-5") > 0
          )
        ).toBe(true);

        const captured = store.captureHistoryEditPrecondition(workspaceId, "h3");
        expect(captured).toBeDefined();
        // The snapshot row before the edited message starts the range; the stream placeholder
        // (sequence 5) is the newest row the edit's interruption deletes.
        expect(captured).toMatchObject({
          editMessageId: "h3",
          rangeStartMessageId: "snap",
          rangeStartHistorySequence: 2,
          newestMessageId: "stream-5",
          newestHistorySequence: 5,
          rangeRowCount: 4,
        });
        // Rows older than the range start are not evidence, and the streaming row hashes by
        // identity only: the same value with h1 absent and the server's empty placeholder in
        // place of the streamed text.
        const placeholder: MuxMessage = {
          id: "stream-5",
          role: "assistant",
          parts: [],
          metadata: { historySequence: 5 },
        };
        expect(captured!.rangeFingerprint).toBe(
          buildHistoryEditPrecondition([...rows.slice(1), placeholder], "h3")!.rangeFingerprint
        );
        expect(store.captureHistoryEditPrecondition(workspaceId, "missing")).toBeUndefined();
      });

      it("does not fence an ephemeral frontend-only row (a /plan show preview)", async () => {
        const rows = [row("h1", 1), row("h2", 2)];
        await hydrateRows(rows);
        const before = store.captureHistoryEditPrecondition(workspaceId, "h2")!;
        // Displayed with a far-future sequence so it sorts last; the backend never held it, so
        // naming it as the newest row would refuse every edit while the preview is visible.
        store.getAggregator(workspaceId)!.addEphemeralMessage({
          id: "plan-display-preview",
          role: "assistant",
          parts: [{ type: "text", text: "# Plan" }],
          metadata: { historySequence: Number.MAX_SAFE_INTEGER, timestamp: 9 },
        });
        expect(store.captureHistoryEditPrecondition(workspaceId, "h2")).toEqual(before);
      });

      it("does not fence a pre-stream error's synthetic row, which has no persisted counterpart", async () => {
        const rows = [row("h1", 1), row("h2", 2)];
        await hydrateRows(rows);
        const attempt = await chatAttempt(workspaceId, 1);
        // No stream-start: the aggregator fabricates an assistant row (locally sequenced 3).
        attempt.push({
          type: "stream-error",
          messageId: "assistant-failed",
          error: "context exceeded",
          errorType: "context_exceeded",
        });
        expect(
          await waitUntil(() =>
            store
              .getAggregator(workspaceId)!
              .getAllMessages()
              .some((message) => message.id === "assistant-failed")
          )
        ).toBe(true);

        const captured = store.captureHistoryEditPrecondition(workspaceId, "h2")!;
        expect(captured).toMatchObject({
          newestMessageId: "h2",
          newestHistorySequence: 2,
          rangeRowCount: 1,
        });
        expect(captured).toEqual(buildHistoryEditPrecondition(rows, "h2")!);

        // A replayed server row with the same id is real evidence again.
        const persisted = row("assistant-failed", 3, "", { partial: true });
        attempt.push(asEvent({ ...persisted, role: "assistant" }));
        expect(
          await waitUntil(
            () =>
              store.captureHistoryEditPrecondition(workspaceId, "h2")?.newestHistorySequence === 3
          )
        ).toBe(true);
      });

      it("settles refreshed after a complete caught-up from an attempt it owns, not from the attempt it aborted", async () => {
        const rows = [row("h1", 1), row("h2", 2)];
        await hydrateRows(rows);
        const before = store.captureHistoryEditPrecondition(workspaceId, "h2")!;
        const first = await chatAttempt(workspaceId, 1);

        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 2,
          editMessageId: "h2",
        });
        expect(await waitUntil(() => !state().isTranscriptCaughtUp)).toBe(true);
        // The aborted attempt's late caught-up proves nothing for this request.
        finishSince(first, rows);
        expect(await settledWithin(request)).toBe("pending");

        const owned = await chatAttempt(workspaceId, 2);
        finishSince(owned, [row("h2", 2, "rewritten on disk")]);
        const outcome = await request;
        expect(outcome.kind).toBe("refreshed");
        if (outcome.kind !== "refreshed") throw new Error("unreachable");
        expect(outcome.candidate.editMessageId).toBe("h2");
        expect(outcome.candidate.rangeFingerprint).not.toBe(before.rangeFingerprint);
        expect(outcome.candidate).toEqual(store.captureHistoryEditPrecondition(workspaceId, "h2")!);
        expect(state().isTranscriptCaughtUp).toBe(true);
      });

      it("stays pending across a failed caught-up and settles refreshed on the loop's retry", async () => {
        const rows = [row("h1", 1), row("h2", 2)];
        await hydrateRows(rows);
        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });

        const failing = await chatAttempt(workspaceId, 2);
        failing.push(failedCaughtUpEvent());
        expect(await waitUntil(() => state().transcriptReplayFailed)).toBe(true);
        expect(await settledWithin(request)).toBe("pending");

        const retry = await chatAttempt(workspaceId, 3);
        finishSince(retry, [row("h2", 2)]);
        expect((await request).kind).toBe("refreshed");
        expect(state().transcriptReplayFailed).toBe(false);
      });

      it("discards cached pre-window pages and re-pages fresh reads down to the predecessor row", async () => {
        // Window [h5, h6]; the user had paged the older epoch [h3, h4] in from cache.
        await hydrateRows([row("h5", 5), row("h6", 6)], true);
        mockHistoryLoadMore.mockResolvedValueOnce({
          messages: [asEvent(row("h3", 3)), asEvent(row("h4", 4))],
          nextCursor: { beforeHistorySequence: 3, beforeMessageId: "h3" },
          hasOlder: true,
        });
        expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");
        const stale = store.captureHistoryEditPrecondition(workspaceId, "h4")!;
        expect(stale.rangeStartHistorySequence).toBe(4);
        mockHistoryLoadMore.mockClear();

        // Fresh reads: h4 was rewritten on disk; the first page lacks the predecessor row.
        const freshH4 = row("h4", 4, "rewritten on disk");
        mockHistoryLoadMore
          .mockResolvedValueOnce({
            messages: [asEvent(freshH4)],
            nextCursor: { beforeHistorySequence: 4, beforeMessageId: "h4" },
            hasOlder: true,
          })
          .mockResolvedValueOnce({
            messages: [asEvent(row("h3", 3))],
            nextCursor: { beforeHistorySequence: 3, beforeMessageId: "h3" },
            hasOlder: true,
          });

        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 4,
          editMessageId: "h4",
        });
        const owned = await chatAttempt(workspaceId, 2);
        finishSince(owned, [row("h6", 6)]);
        const outcome = await request;
        expect(outcome.kind).toBe("refreshed");
        if (outcome.kind !== "refreshed") throw new Error("unreachable");

        // Paged from the window floor, twice: the lookback row (sequence 3) needed a second page.
        expect(mockHistoryLoadMore).toHaveBeenCalledTimes(2);
        expect(mockHistoryLoadMore).toHaveBeenNthCalledWith(1, {
          workspaceId,
          cursor: { beforeHistorySequence: 5, beforeMessageId: "h5" },
          windowed: true,
        });
        expect(mockHistoryLoadMore).toHaveBeenNthCalledWith(2, {
          workspaceId,
          cursor: { beforeHistorySequence: 4, beforeMessageId: "h4" },
          windowed: true,
        });
        expect(state().muxMessages.map((message) => message.id)).toEqual(["h3", "h4", "h5", "h6"]);
        // Regression: the cached target row was replaced by the fresh copy.
        expect(outcome.candidate.rangeFingerprint).not.toBe(stale.rangeFingerprint);
        const fresh = buildHistoryEditPrecondition(
          [row("h3", 3), freshH4, row("h5", 5), row("h6", 6)],
          "h4"
        );
        expect(fresh).toBeDefined();
        expect(outcome.candidate).toEqual(fresh!);
      });

      it("reports target-not-found only once fresh reads reach the start of history", async () => {
        await hydrateRows([row("h5", 5), row("h6", 6)], true);
        mockHistoryLoadMore.mockResolvedValueOnce({
          messages: [asEvent(row("h4", 4))],
          nextCursor: { beforeHistorySequence: 4, beforeMessageId: "h4" },
          hasOlder: true,
        });
        expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");
        // h4 is gone on disk: the fresh read finds nothing older than the window.
        mockHistoryLoadMore.mockResolvedValueOnce({
          messages: [],
          nextCursor: null,
          hasOlder: false,
        });

        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 4,
          editMessageId: "h4",
        });
        finishSince(await chatAttempt(workspaceId, 2), [row("h6", 6)]);
        expect(await request).toEqual({ kind: "target-not-found" });
        expect(state().hasOlderHistory).toBe(false);
      });

      it("re-pages below a windowed replay through a not-pageable page, never reporting target-not-found", async () => {
        // Window [h5, h6] of a longer epoch (#4961); the edited row h4 sits below the floor.
        await hydrateRows([row("h5", 5), row("h6", 6)], true);
        mockHistoryLoadMore
          .mockResolvedValueOnce({
            messages: [],
            nextCursor: null,
            hasOlder: false,
            notPageable: true,
          })
          .mockResolvedValueOnce({
            messages: [asEvent(row("h3", 3)), asEvent(row("h4", 4))],
            nextCursor: null,
            hasOlder: false,
          });

        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 4,
          editMessageId: "h4",
        });
        finishSince(await chatAttempt(workspaceId, 2), [row("h6", 6)]);
        expect((await request).kind).toBe("refreshed");
        // The not-pageable windowed page is retried once, same cursor, as today's unbounded page.
        const cursor = { beforeHistorySequence: 5, beforeMessageId: "h5" };
        expect(mockHistoryLoadMore.mock.calls.map(([input]) => input)).toEqual([
          { workspaceId, cursor, windowed: true },
          { workspaceId, cursor },
        ]);
        expect(state().muxMessages.map((message) => message.id)).toEqual(["h3", "h4", "h5", "h6"]);
      });

      it("fails, rather than reporting the target gone, when an older-page read errors", async () => {
        await hydrateRows([row("h5", 5), row("h6", 6)], true);
        mockHistoryLoadMore.mockResolvedValueOnce({
          messages: [asEvent(row("h4", 4))],
          nextCursor: { beforeHistorySequence: 4, beforeMessageId: "h4" },
          hasOlder: true,
        });
        expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");
        mockHistoryLoadMore.mockRejectedValueOnce(new Error("disk unavailable"));

        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 4,
          editMessageId: "h4",
        });
        finishSince(await chatAttempt(workspaceId, 2), [row("h6", 6)]);
        const outcome = await request;
        expect(outcome.kind).toBe("failed");
      });

      it("fails when the subscription loop ends before delivering a baseline", async () => {
        await hydrateRows([row("h1", 1)]);
        const request = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });
        await chatAttempt(workspaceId, 2);
        store.removeWorkspace(workspaceId);
        expect((await request).kind).toBe("failed");
      });

      it("supersedes the pending request when a newer one is made for the workspace", async () => {
        await hydrateRows([row("h1", 1), row("h2", 2)]);
        const first = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });
        const second = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 2,
          editMessageId: "h2",
        });
        expect(await first).toEqual({ kind: "superseded" });
        expect(await settledWithin(second)).toBe("pending");
        finishSince(await chatAttempt(workspaceId, 2), [row("h2", 2)]);
        const outcome = await second;
        expect(outcome.kind).toBe("refreshed");
        if (outcome.kind !== "refreshed") throw new Error("unreachable");
        expect(outcome.candidate.editMessageId).toBe("h2");
      });

      it("cancels on workspace switch, explicit cancel and disposal, releasing every waiter", async () => {
        await hydrateRows([row("h1", 1)]);
        const switched = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });
        store.setActiveWorkspaceId(otherWorkspaceId);
        expect(await settledWithin(switched, 0)).toEqual({ kind: "cancelled" });

        // Not subscribed: nothing can deliver a baseline for a workspace the user left.
        expect(
          await settledWithin(
            store.requestTranscriptRefresh(workspaceId, {
              throughSequence: 1,
              editMessageId: "h1",
            }),
            0
          )
        ).toEqual({ kind: "cancelled" });

        store.setActiveWorkspaceId(workspaceId);
        await chatAttempt(workspaceId, 2);
        const cancelled = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });
        store.cancelTranscriptRefresh(workspaceId);
        expect(await settledWithin(cancelled, 0)).toEqual({ kind: "cancelled" });
        // Cancelling with nothing pending is a no-op.
        store.cancelTranscriptRefresh(workspaceId);

        const disposed = store.requestTranscriptRefresh(workspaceId, {
          throughSequence: 1,
          editMessageId: "h1",
        });
        store.dispose();
        expect(await settledWithin(disposed, 0)).toEqual({ kind: "cancelled" });
        recreateStore();
      });
    });
  });

  describe("live usage identity pinning", () => {
    it("prices live Coder usage via the stream's pinned metadataModel", async () => {
      const workspaceId = "live-coder-usage-pinned";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      // The store's providers config knows nothing about this Coder instance
      // (removed/retagged mid-stream): live re-resolution would leave the raw
      // coder ID unpriced, so pricing and identity must come from the
      // backend-stamped metadataModel on stream-start.
      await send(caughtUpEvent(), {
        type: "stream-start",
        workspaceId,
        messageId: "msg-live-coder",
        historySequence: 1,
        model: "coder:prod-anthropic/claude-sonnet-4-20250514",
        metadataModel: "anthropic:claude-sonnet-4-20250514",
        startTime: 1_000,
      });
      await send({
        type: "usage-delta",
        workspaceId,
        messageId: "msg-live-coder",
        usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
        cumulativeUsage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      });

      const usage = store.getWorkspaceUsage(workspaceId);
      expect(usage.liveMetadataModel).toBe("anthropic:claude-sonnet-4-20250514");
      expect(usage.liveCostUsage?.input.cost_usd).toBeGreaterThan(0);
    });

    it("keeps tool-model usage on replayed rows and live stream-end for turn cache health", async () => {
      const workspaceId = "live-tool-usage-cache-health";
      const MODEL = "anthropic:claude-sonnet-5-5";
      const coldToolUsage = {
        toolName: "task",
        model: MODEL,
        usage: { inputTokens: 31_000, cachedInputTokens: 0, outputTokens: 10, totalTokens: 31_010 },
        providerMetadata: { anthropic: { cacheCreationInputTokens: 30_000 } },
      };
      const warmUsage = {
        inputTokens: 1_000,
        cachedInputTokens: 900,
        outputTokens: 10,
        totalTokens: 1_010,
      };
      // Every event goes through the onChat output schema, which strips unknown fields.
      const wire = (event: unknown) => WorkspaceChatMessageSchema.parse(event);
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send(
        wire({
          type: "message",
          id: "replayed-turn",
          role: "assistant",
          parts: [{ type: "text", text: "replayed" }],
          metadata: {
            historySequence: 1,
            timestamp: 1,
            model: MODEL,
            usage: warmUsage,
            toolModelUsages: [coldToolUsage],
          },
        }),
        caughtUpEvent(),
        wire({
          type: "stream-start",
          workspaceId,
          messageId: "live-turn",
          historySequence: 2,
          model: MODEL,
          startTime: 2,
        }),
        wire({
          type: "stream-end",
          workspaceId,
          messageId: "live-turn",
          metadata: {
            model: MODEL,
            historySequence: 2,
            timestamp: 3,
            usage: warmUsage,
            toolModelUsages: [coldToolUsage],
          },
          parts: [],
        })
      );

      const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
      expect(turns.map((turn) => [turn.messageId, turn.cacheWriteTokens])).toEqual([
        ["live-turn", 30_000],
        ["replayed-turn", 30_000],
      ]);
    });
  });

  describe("session usage refresh on activation", () => {
    it("hydrates usage only for selected workspaces or subscribed consumers", async () => {
      const workspaces = Array.from({ length: 546 }, (_, i) => makeWorkspaceMetadata("lazy-" + i));
      store.syncWorkspaces(new Map(workspaces.map((workspace) => [workspace.id, workspace])));
      expect(mockGetSessionUsage).not.toHaveBeenCalled();

      const unsubscribe = store.subscribeUsage("lazy-0", () => undefined);
      const unsubscribeSecond = store.subscribeUsage("lazy-0", () => undefined);
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(1);
      expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "lazy-0" });
      await tick(0);
      expect(store.isSessionUsageKnown("lazy-0")).toBe(true);
      expect(store.isSessionUsageKnown("lazy-1")).toBe(false);
      unsubscribe();
      unsubscribeSecond();
      const unsubscribeCached = store.subscribeUsage("lazy-0", () => undefined);
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(1);
      unsubscribeCached();

      store.setActiveWorkspaceId("lazy-1");
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(2);
      expect(mockGetSessionUsage).toHaveBeenLastCalledWith({ workspaceId: "lazy-1" });
    });

    it("hydrates early usage subscribers when metadata and the client become available", () => {
      store.setClient(null);
      const unsubscribe = store.subscribeUsage("early-usage", () => undefined);
      createAndAddWorkspace(store, "early-usage", {}, false);
      createAndAddWorkspace(store, "hidden-usage", {}, false);
      expect(mockGetSessionUsage).not.toHaveBeenCalled();
      const client = mockClient as unknown as Parameters<WorkspaceStore["setClient"]>[0];
      store.setClient(client);
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(1);
      expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "early-usage" });
      store.setClient(null);
      store.setClient(client);
      expect(mockGetSessionUsage).toHaveBeenCalledTimes(2);
      unsubscribe();
    });

    it("re-fetches persisted session usage when switching to an inactive workspace", async () => {
      const sessionUsageData = {
        byModel: {
          "claude-sonnet-4": {
            input: { tokens: 1000, cost_usd: 0.003 },
            cached: { tokens: 0, cost_usd: 0 },
            cacheCreate: { tokens: 0, cost_usd: 0 },
            output: { tokens: 100, cost_usd: 0.0015 },
            reasoning: { tokens: 0, cost_usd: 0 },
          },
        },
        version: 1 as const,
      };

      mockGetSessionUsage.mockImplementation(({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === "workspace-2") {
          return Promise.resolve(sessionUsageData);
        }
        return Promise.resolve(undefined);
      });

      createAndAddWorkspace(store, "workspace-1", {}, false);
      createAndAddWorkspace(store, "workspace-2", {}, false);

      store.setActiveWorkspaceId("workspace-1");
      await tick(10);

      // Clear call history to isolate the activation fetch.
      mockGetSessionUsage.mockClear();

      store.setActiveWorkspaceId("workspace-2");
      await tick(10);

      // Activation should trigger a fresh fetch for workspace-2.
      expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "workspace-2" });

      const usage = store.getWorkspaceUsage("workspace-2");
      expect(usage.sessionTotal).toBeDefined();
      expect(usage.sessionTotal!.input.tokens).toBe(1000);
    });

    it("ignores stale session-usage fetch when a newer refresh supersedes it", async () => {
      let resolveFirst!: (value: unknown) => void;
      const firstFetch = new Promise((resolve) => {
        resolveFirst = resolve;
      });

      const freshData = {
        byModel: {
          "claude-sonnet-4": {
            input: { tokens: 9999, cost_usd: 0.03 },
            cached: { tokens: 0, cost_usd: 0 },
            cacheCreate: { tokens: 0, cost_usd: 0 },
            output: { tokens: 500, cost_usd: 0.0075 },
            reasoning: { tokens: 0, cost_usd: 0 },
          },
        },
        version: 1 as const,
      };

      const staleData = {
        byModel: {
          "claude-sonnet-4": {
            input: { tokens: 1, cost_usd: 0.000003 },
            cached: { tokens: 0, cost_usd: 0 },
            cacheCreate: { tokens: 0, cost_usd: 0 },
            output: { tokens: 1, cost_usd: 0.0000015 },
            reasoning: { tokens: 0, cost_usd: 0 },
          },
        },
        version: 1 as const,
      };

      let callCount = 0;
      mockGetSessionUsage.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // The first activation is slow.
          return firstFetch;
        }
        // The second activation resolves immediately with fresh data.
        return Promise.resolve(freshData);
      });

      createAndAddWorkspace(store, "workspace-1", {}, false);
      store.setActiveWorkspaceId("workspace-1");
      await tick(10);

      // Trigger a second activation (rapid switch away and back).
      store.setActiveWorkspaceId(null);
      store.setActiveWorkspaceId("workspace-1");
      await tick(10);

      // Now resolve the stale first fetch.
      resolveFirst(staleData);
      await tick(10);

      // The stale response should be ignored; fresh data should win.
      const usage = store.getWorkspaceUsage("workspace-1");
      expect(usage.sessionTotal).toBeDefined();
      expect(usage.sessionTotal!.input.tokens).toBe(9999);
    });
  });

  describe("open sub-agent usage", () => {
    const usageOf = (inputTokens: number, inputCost: number) => ({
      input: { tokens: inputTokens, cost_usd: inputCost },
      cached: { tokens: 0, cost_usd: 0 },
      cacheCreate: { tokens: 0, cost_usd: 0 },
      output: { tokens: 0, cost_usd: 0 },
      reasoning: { tokens: 0, cost_usd: 0 },
    });
    const ledger = (inputTokens: number, rolledUpFrom?: Record<string, true>) => ({
      byModel: { "claude-opus": usageOf(inputTokens, inputTokens / 100) },
      version: 1 as const,
      ...(rolledUpFrom ? { rolledUpFrom } : {}),
    });
    const projection = (children: Record<string, [inputTokens: number, count: number]>) => ({
      children: Object.fromEntries(
        Object.entries(children).map(([id, [inputTokens, workspaceCount]]) => [
          id,
          { byModel: { "claude-opus": usageOf(inputTokens, inputTokens / 100) }, workspaceCount },
        ])
      ),
    });
    const shownInputTokens = (workspaceId: string) =>
      sumSessionCostUsage(store.getWorkspaceUsage(workspaceId))?.input.tokens;
    const rollUpDelta = (source: string, inputTokens: number): WorkspaceChatMessage => ({
      type: "session-usage-delta",
      workspaceId: "parent",
      sourceWorkspaceId: source,
      byModelDelta: { "claude-opus": usageOf(inputTokens, inputTokens / 100) },
      timestamp: 1,
    });

    it("adds open sub-agents to the session cost of their parent only", async () => {
      mockGetSessionUsage.mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve(workspaceId === "parent" ? ledger(100) : undefined)
      );
      mockGetSubagentUsage.mockImplementation(({ workspaceId }: { workspaceId: string }) =>
        Promise.resolve(projection(workspaceId === "parent" ? { child: [500, 3] } : {}))
      );
      // Real load order: the parent registers (and fetches usage) before its children exist
      // in frontend metadata, so the store must not decide from metadata that it has none.
      createAndAddWorkspace(store, "parent");
      await tick(10);
      createAndAddWorkspace(store, "child", { parentWorkspaceId: "parent" }, false);

      expect(store.getWorkspaceUsage("child").subagentTotal).toBeUndefined();
      const usage = store.getWorkspaceUsage("parent");
      expect(usage.sessionTotal?.input.tokens).toBe(100);
      expect(usage.subagentCount).toBe(3);
      expect(shownInputTokens("parent")).toBe(600);
      expect(sumSessionCostUsage(usage)?.input.cost_usd).toBe(6);
    });

    it("counts a child once when the ledger already rolled it up", async () => {
      // The ledger read ran after the roll-up, the projection read before it.
      mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(600, { child: true })));
      mockGetSubagentUsage.mockImplementation(() =>
        Promise.resolve(projection({ child: [500, 1], other: [50, 2] }))
      );
      createAndAddWorkspace(store, "parent");
      await tick(10);

      expect(shownInputTokens("parent")).toBe(650);
      expect(store.getWorkspaceUsage("parent").subagentCount).toBe(2);
    });

    it("counts a rolled-up child once and refetches the ledger", async () => {
      mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(100)));
      mockGetSubagentUsage.mockImplementation(() =>
        Promise.resolve(projection({ child: [500, 1] }))
      );
      const send = openChat("parent");
      createAndAddWorkspace(store, "parent");
      await send(caughtUpEvent());
      await tick(10);
      expect(shownInputTokens("parent")).toBe(600);
      mockGetSessionUsage.mockClear();
      // Hold the refetch, so the delta handler alone decides what the tab shows.
      mockGetSessionUsage.mockImplementation(() => new Promise(() => undefined));

      await send(rollUpDelta("child", 500));
      expect(shownInputTokens("parent")).toBe(600);
      await send(rollUpDelta("child", 500));
      expect(shownInputTokens("parent")).toBe(600);
      expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "parent" });
    });

    it("a sub-agent's removal leaves the shown tokens and session cache health unchanged", async () => {
      const cacheUsage = (read: number, write: number) => ({
        ...usageOf(1_000, 0.01),
        cached: { tokens: read, cost_usd: read / 1e6 },
        cacheCreate: { tokens: write, cost_usd: write / 1e5 },
      });
      const child = cacheUsage(10_000, 20_000);
      mockGetSessionUsage.mockImplementation(() =>
        Promise.resolve({ byModel: { "claude-opus": cacheUsage(30_000, 5_000) }, version: 1 })
      );
      mockGetSubagentUsage.mockImplementation(() =>
        Promise.resolve({
          children: { child: { byModel: { "claude-opus": child }, workspaceCount: 1 } },
        })
      );
      const send = openChat("parent");
      createAndAddWorkspace(store, "parent");
      await send(caughtUpEvent());
      await tick(10);
      const shown = () => {
        const usage = store.getWorkspaceUsage("parent");
        return { tokens: sumSessionTokens(usage), cache: getSessionCacheHealth(usage) };
      };
      const before = shown();
      expect(before.tokens).toBe(67_000);
      expect(before.cache?.cacheWriteTokens).toBe(25_000);
      mockGetSessionUsage.mockImplementation(() => new Promise(() => undefined));

      await send({
        type: "session-usage-delta",
        workspaceId: "parent",
        sourceWorkspaceId: "child",
        byModelDelta: { "claude-opus": child },
        timestamp: 1,
      });

      const after = shown();
      expect(after.tokens).toBe(before.tokens);
      expect(after.cache?.cacheWriteTokens).toBe(before.cache?.cacheWriteTokens);
      expect(after.cache?.readRatio).toBeCloseTo(before.cache?.readRatio ?? NaN, 12);
      expect(after.cache?.rewriteCostUsd).toBeCloseTo(before.cache?.rewriteCostUsd ?? NaN, 12);
    });

    it("runs one trailing projection fetch for refreshes asked while one is in flight", async () => {
      const parentResponses: Array<(value: unknown) => void> = [];
      mockGetSubagentUsage.mockImplementation(
        ({ workspaceId }: { workspaceId: string }) =>
          new Promise((resolve) => {
            if (workspaceId === "parent") parentResponses.push(resolve);
            else resolve(projection({}));
          })
      );
      createAndAddWorkspace(store, "other");
      createAndAddWorkspace(store, "parent");
      store.setActiveWorkspaceId("other");
      store.setActiveWorkspaceId("parent");
      expect(parentResponses).toHaveLength(1);

      parentResponses[0](projection({ child: [999, 1] }));
      await tick(0);
      expect(shownInputTokens("parent")).toBe(999);
      expect(parentResponses).toHaveLength(2);
      parentResponses[1](projection({ child: [7, 1] }));
      await tick(0);

      expect(shownInputTokens("parent")).toBe(7);
      expect(parentResponses).toHaveLength(2);
    });

    it("leaves a self delta to the refetch for its usage change", async () => {
      // Headless spend (status titles, bash AI proxy) reports the workspace itself as source and
      // sends usage-changed, whose ledger refetch can land first: this ledger already holds it.
      mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(101)));
      const send = openChat("parent");
      createAndAddWorkspace(store, "parent");
      await send(caughtUpEvent());
      await tick(10);
      expect(shownInputTokens("parent")).toBe(101);
      mockGetSessionUsage.mockClear();

      await send(rollUpDelta("parent", 1));

      expect(shownInputTokens("parent")).toBe(101);
      expect(mockGetSessionUsage).not.toHaveBeenCalled();
    });

    it("sums model keys named after Object.prototype members", async () => {
      const byModel = Object.fromEntries(
        ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"].map((key) => [
          key,
          usageOf(10, 0.1),
        ])
      );
      mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(100)));
      mockGetSubagentUsage.mockImplementation(() =>
        Promise.resolve({
          children: {
            a: { byModel, workspaceCount: 1 },
            b: { byModel, workspaceCount: 1 },
          },
        })
      );
      const send = openChat("parent");
      createAndAddWorkspace(store, "parent");
      await send(caughtUpEvent());
      await tick(10);
      mockGetSessionUsage.mockImplementation(() => new Promise(() => undefined));

      await send({
        type: "session-usage-delta",
        workspaceId: "parent",
        sourceWorkspaceId: "removed-child",
        byModelDelta: byModel,
        timestamp: 1,
      });

      // Ledger 100, two sub-agent subtrees of 5 x 10, one roll-up delta of 5 x 10.
      expect(shownInputTokens("parent")).toBe(100 + 100 + 50);
    });

    describe("usage changes", () => {
      /** Feed the activity subscription; the store is recreated so it subscribes to it. */
      const openActivity = async () => {
        const subscriptions: Array<
          ReturnType<typeof createControllableAsyncIterable<WorkspaceActivityEvent>>
        > = [];
        mockActivitySubscribe.mockImplementation(async function* (_input, options) {
          const activity = createControllableAsyncIterable<WorkspaceActivityEvent>();
          subscriptions.push(activity);
          options?.signal?.addEventListener("abort", () => activity.close(), { once: true });
          yield* activity.iterable;
        });
        recreateStore();
        await tick(10);
        const pushUsage = async (workspaceId: string) => {
          subscriptions.at(-1)!.push({ type: "usage-changed", workspaceId });
          await tick(0);
        };
        /** The subscription ends, and the store subscribes again and lists activity. */
        const resubscribe = async () => {
          const count = subscriptions.length;
          subscriptions.at(-1)!.close();
          expect(await waitUntil(() => subscriptions.length > count)).toBe(true);
          await tick(10);
        };
        return { pushUsage, resubscribe };
      };
      const projectionFetches = () =>
        mockGetSubagentUsage.mock.calls.map(([input]) => input.workspaceId);
      const addParentWithChildren = async (childIds: string[]) => {
        createAndAddWorkspace(store, "parent");
        for (const childId of childIds) {
          createAndAddWorkspace(store, childId, { parentWorkspaceId: "parent" }, false);
        }
        await tick(10);
        mockGetSessionUsage.mockClear();
        mockGetSubagentUsage.mockClear();
      };

      it("refreshes every shown ancestor's projection when a nested sub-agent's usage moves", async () => {
        const { pushUsage } = await openActivity();
        createAndAddWorkspace(store, "parent");
        createAndAddWorkspace(store, "child", { parentWorkspaceId: "parent" }, false);
        createAndAddWorkspace(store, "grandchild", { parentWorkspaceId: "child" }, false);
        await tick(10);
        mockGetSessionUsage.mockClear();
        mockGetSubagentUsage.mockClear();

        await pushUsage("grandchild");

        expect(projectionFetches()).toEqual(["parent"]);
        expect(mockGetSessionUsage).not.toHaveBeenCalled();
      });

      it("refetches the shown usage when the activity subscription resubscribes", async () => {
        // Usage changes while the subscription was down are not replayed.
        const { resubscribe } = await openActivity();
        await addParentWithChildren(["child"]);

        await resubscribe();

        expect(mockGetSessionUsage.mock.calls.map(([input]) => input.workspaceId)).toEqual([
          "parent",
        ]);
        expect(projectionFetches()).toEqual(["parent"]);
      });

      it("refetches only the projection on resubscribe while the own stream is live here", async () => {
        const { resubscribe } = await openActivity();
        const send = openChat("parent");
        await addParentWithChildren([]);
        await send(caughtUpEvent(), streamStartEvent("parent", "stream-1"));
        mockGetSessionUsage.mockClear();
        mockGetSubagentUsage.mockClear();

        await resubscribe();

        expect(mockGetSessionUsage).not.toHaveBeenCalled();
        expect(projectionFetches()).toEqual(["parent"]);
      });

      it("refetches nothing more for the first activity list", async () => {
        // Registration and activation fetch the usage: the first list is no resubscribe.
        recreateStore();
        createAndAddWorkspace(store, "parent");
        const registrationFetches = mockGetSessionUsage.mock.calls.length;

        await tick(10);

        expect(mockGetSessionUsage).toHaveBeenCalledTimes(registrationFetches);
      });

      it("leaves the own ledger to the end of a stream that is live here", async () => {
        // A usage-change refetch during the stream can already hold the settled stream, and
        // stream-end adds that stream's usage too: the refetch at stream end replaces both.
        const { pushUsage } = await openActivity();
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(100)));
        const send = openChat("parent");
        await addParentWithChildren([]);
        await send(caughtUpEvent(), streamStartEvent("parent", "stream-1"));
        mockGetSessionUsage.mockClear();

        await pushUsage("parent");
        expect(mockGetSessionUsage).not.toHaveBeenCalled();
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(150)));
        await send(streamEndEvent("parent", "stream-1"));
        await tick(0);

        expect(mockGetSessionUsage).toHaveBeenCalledTimes(1);
        expect(shownInputTokens("parent")).toBe(150);
      });

      it("refetches the own ledger when a stream that is live here fails", async () => {
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(100)));
        const send = openChat("parent");
        await addParentWithChildren([]);
        await send(caughtUpEvent(), streamStartEvent("parent", "stream-1"));
        mockGetSessionUsage.mockClear();

        await send({
          type: "stream-error",
          messageId: "stream-1",
          error: "provider failed",
          errorType: "unknown",
        });

        expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId: "parent" });
      });

      it("shows a roll-up whose delta never reached the parent's chat", async () => {
        const { pushUsage } = await openActivity();
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(100)));
        const send = openChat("parent");
        await addParentWithChildren(["child"]);
        await send(caughtUpEvent());
        expect(shownInputTokens("parent")).toBe(100);
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(ledger(600, { child: true })));

        // A hidden workspace's own usage change fetches no ledger.
        await pushUsage("child");
        expect(mockGetSessionUsage).not.toHaveBeenCalled();
        await pushUsage("parent");

        expect(shownInputTokens("parent")).toBe(600);
      });

      it("coalesces a burst of 50 sub-agent usage changes into one fetch and one trailing fetch", async () => {
        const { pushUsage } = await openActivity();
        const children = Array.from({ length: 50 }, (_, index) => `child-${index}`);
        await addParentWithChildren(children);
        const held: Array<() => void> = [];
        mockGetSubagentUsage.mockImplementation(
          () => new Promise((resolve) => held.push(() => resolve(projection({}))))
        );

        for (const childId of children) {
          await pushUsage(childId);
        }
        expect(mockGetSubagentUsage).toHaveBeenCalledTimes(1);
        held[0]();
        await tick(0);
        expect(mockGetSubagentUsage).toHaveBeenCalledTimes(2);
        held[1]();
        await tick(0);

        expect(mockGetSubagentUsage).toHaveBeenCalledTimes(2);
        expect(mockGetSessionUsage).not.toHaveBeenCalled();
      });
    });

    it("does not let a fetch on a replaced client block the new client's projection fetches", async () => {
      const responses: Array<(value: unknown) => void> = [];
      mockGetSubagentUsage.mockImplementation(
        () => new Promise((resolve) => responses.push(resolve))
      );
      createAndAddWorkspace(store, "parent");
      expect(responses).toHaveLength(1);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient({ ...mockClient } as any);
      expect(responses).toHaveLength(2);
      // The old client's fetch settles last: the new client's fetch still holds the slot.
      responses[0](projection({}));
      await tick(0);
      store.setActiveWorkspaceId(null);
      store.setActiveWorkspaceId("parent");

      expect(responses).toHaveLength(2);
    });

    it("lets a refresh run after a hung projection fetch misses its deadline", async () => {
      recreateStore(undefined, { subagentUsageFetchTimeoutMs: 20 });
      mockGetSubagentUsage.mockImplementation(
        (_input, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("timed out")), {
              once: true,
            });
          })
      );
      createAndAddWorkspace(store, "parent");
      store.setActiveWorkspaceId(null);
      store.setActiveWorkspaceId("parent");
      expect(mockGetSubagentUsage).toHaveBeenCalledTimes(1);

      expect(await waitUntil(() => mockGetSubagentUsage.mock.calls.length === 2)).toBe(true);
    });

    it("drops the projection of a fetch that outlived its workspace's removal", async () => {
      const responses: Array<(value: unknown) => void> = [];
      mockGetSubagentUsage.mockImplementation(
        () => new Promise((resolve) => responses.push(resolve))
      );
      createAndAddWorkspace(store, "parent");
      store.removeWorkspace("parent");
      createAndAddWorkspace(store, "parent");
      expect(responses).toHaveLength(2);

      responses[1](projection({ child: [7, 1] }));
      await tick(0);
      responses[0](projection({ child: [999, 1] }));
      await tick(0);

      expect(shownInputTokens("parent")).toBe(7);
    });

    it("refreshes the shown ancestors' projections when a sub-agent registers", async () => {
      // Its usage can change before its parent link reaches this store.
      createAndAddWorkspace(store, "parent");
      await tick(10);
      mockGetSubagentUsage.mockClear();

      createAndAddWorkspace(store, "child", { parentWorkspaceId: "parent" }, false);

      expect(mockGetSubagentUsage.mock.calls.map(([input]) => input.workspaceId)).toEqual([
        "parent",
      ]);
    });

    it("starts a fresh projection fetch for a workspace re-added while its old fetch hangs", () => {
      mockGetSubagentUsage.mockImplementation(() => new Promise(() => undefined));
      createAndAddWorkspace(store, "parent");
      store.removeWorkspace("parent");
      createAndAddWorkspace(store, "parent");

      expect(mockGetSubagentUsage).toHaveBeenCalledTimes(2);
    });

    it("refreshes the ancestors' projections when a nested sub-agent is removed", async () => {
      // A grandchild rolls into the child's ledger: no delta reaches the parent.
      createAndAddWorkspace(store, "parent");
      createAndAddWorkspace(store, "child", { parentWorkspaceId: "parent" }, false);
      createAndAddWorkspace(store, "grandchild", { parentWorkspaceId: "child" }, false);
      await tick(10);
      mockGetSubagentUsage.mockClear();

      store.removeWorkspace("grandchild");

      expect(mockGetSubagentUsage.mock.calls.map(([input]) => input.workspaceId)).toContain(
        "parent"
      );
    });
  });

  // Loaded session usage is repriced against the current provider config, except for
  // costs-included rows, whose zero costs are real: repricing them would inflate totals.
  describe("session usage repricing", () => {
    // A flat-priced model: $5/M input and $25/M output tokens.
    const BILLABLE_MODEL = "anthropic:claude-opus-4-5";
    const OPUS_COST_OF_1000_IN_100_OUT = { input: 0.005, output: 0.0025 };
    // No pricing metadata, unless a provider config maps it to a priced model.
    const CUSTOM_MODEL = "ollama:custom";
    const MAPPED_CUSTOM_CONFIG = {
      ollama: {
        apiKeySet: false,
        isEnabled: true,
        isConfigured: true,
        models: [{ id: "custom", mappedToModel: BILLABLE_MODEL }],
      },
    };

    const usageRow = (
      costs: { input: number; output: number },
      markers: { costsIncluded?: boolean; hasUnknownCosts?: boolean } = {}
    ) => ({
      input: { tokens: 1000, cost_usd: costs.input },
      cached: { tokens: 0, cost_usd: 0 },
      cacheCreate: { tokens: 0, cost_usd: 0 },
      output: { tokens: 100, cost_usd: costs.output },
      reasoning: { tokens: 0, cost_usd: 0 },
      ...markers,
    });
    type UsageRow = ReturnType<typeof usageRow>;

    /** Load one row as both the model's session bucket and the last request. */
    const loadUsage = async (workspaceId: string, model: string, row: UsageRow) => {
      mockGetSessionUsage.mockImplementation((input: { workspaceId: string }) =>
        Promise.resolve(
          input.workspaceId === workspaceId
            ? {
                byModel: { [model]: structuredClone(row) },
                lastRequest: { model, usage: structuredClone(row), timestamp: 1 },
                version: 1 as const,
              }
            : undefined
        )
      );
      // A caught-up chat: before catch-up, usage reads come from a pre-replay snapshot.
      mockChatScript([caughtUpEvent()], { keepOpen: true });
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => store.isSessionUsageKnown(workspaceId))).toBe(true);
      expect(await waitUntil(() => store.getWorkspaceState(workspaceId).loading === false)).toBe(
        true
      );
      // Repricing runs once the provider config has loaded too.
      await tick(10);
      const usage = store.getWorkspaceUsage(workspaceId);
      return { bucket: usage.sessionByModel?.[model], lastRequest: usage.lastRequest?.usage };
    };

    const expectCosts = (row: unknown, costs: { input: number; output: number }) => {
      expect(row).toMatchObject({ input: { tokens: 1000 }, output: { tokens: 100 } });
      const priced = row as UsageRow;
      expect(priced.input.cost_usd).toBeCloseTo(costs.input, 10);
      expect(priced.output.cost_usd).toBeCloseTo(costs.output, 10);
    };

    it("reprices recorded costs with the current model pricing", async () => {
      // One non-zero component is enough to rule out the legacy costs-included heuristic.
      const { bucket, lastRequest } = await loadUsage(
        "reprice-stale-costs",
        BILLABLE_MODEL,
        usageRow({ input: 0, output: 1 })
      );

      expectCosts(bucket, OPUS_COST_OF_1000_IN_100_OUT);
      expectCosts(lastRequest, OPUS_COST_OF_1000_IN_100_OUT);
    });

    it("keeps the zero costs of rows marked as costs-included", async () => {
      const { bucket, lastRequest } = await loadUsage(
        "reprice-costs-included",
        BILLABLE_MODEL,
        // The costsIncluded marker wins over a stale unknown-cost flag.
        usageRow({ input: 0, output: 0 }, { costsIncluded: true, hasUnknownCosts: true })
      );

      expectCosts(bucket, { input: 0, output: 0 });
      expectCosts(lastRequest, { input: 0, output: 0 });
    });

    it("keeps legacy all-zero costs of a billable model as costs-included", async () => {
      const { bucket, lastRequest } = await loadUsage(
        "reprice-legacy-zero-costs",
        BILLABLE_MODEL,
        usageRow({ input: 0, output: 0 })
      );

      expectCosts(bucket, { input: 0, output: 0 });
      expectCosts(lastRequest, { input: 0, output: 0 });
      expect(bucket).not.toHaveProperty("hasUnknownCosts");
    });

    it("prices rows recorded without pricing metadata", async () => {
      const { bucket, lastRequest } = await loadUsage(
        "reprice-unknown-costs",
        BILLABLE_MODEL,
        usageRow({ input: 0, output: 0 }, { hasUnknownCosts: true })
      );

      expectCosts(bucket, OPUS_COST_OF_1000_IN_100_OUT);
      expectCosts(lastRequest, OPUS_COST_OF_1000_IN_100_OUT);
    });

    it("does not treat all-zero costs of an unpriced model as costs-included", async () => {
      const { bucket, lastRequest } = await loadUsage(
        "reprice-unpriced-zero-costs",
        CUSTOM_MODEL,
        usageRow({ input: 0, output: 0 })
      );

      // Repricing an unpriced model strips the costs and flags them as unknown.
      expect(bucket).toMatchObject({ hasUnknownCosts: true, input: { tokens: 1000 } });
      expect(bucket?.input.cost_usd).toBeUndefined();
      expect(lastRequest).toMatchObject({ hasUnknownCosts: true });
    });

    it("classifies a mapped custom model by the pricing of its mapped model", async () => {
      mockGetProvidersConfig.mockResolvedValueOnce(MAPPED_CUSTOM_CONFIG);
      recreateStore();

      const { bucket, lastRequest } = await loadUsage(
        "reprice-mapped-zero-costs",
        CUSTOM_MODEL,
        usageRow({ input: 0, output: 0 })
      );

      expectCosts(bucket, { input: 0, output: 0 });
      expectCosts(lastRequest, { input: 0, output: 0 });
      expect(bucket).not.toHaveProperty("hasUnknownCosts");
    });

    it("prices unknown-cost rows once a provider config change maps their model", async () => {
      const workspaceId = "reprice-after-mapping";
      const before = await loadUsage(workspaceId, CUSTOM_MODEL, usageRow({ input: 0, output: 0 }));
      expect(before.bucket).toMatchObject({ hasUnknownCosts: true });

      mockGetProvidersConfig.mockResolvedValueOnce(MAPPED_CUSTOM_CONFIG);
      providerConfigChanges.push(undefined);

      expect(
        await waitUntil(
          () =>
            store.getWorkspaceUsage(workspaceId).sessionByModel?.[CUSTOM_MODEL]?.input.cost_usd !==
            undefined
        )
      ).toBe(true);
      const usage = store.getWorkspaceUsage(workspaceId);
      expectCosts(usage.sessionByModel?.[CUSTOM_MODEL], OPUS_COST_OF_1000_IN_100_OUT);
      expectCosts(usage.lastRequest?.usage, OPUS_COST_OF_1000_IN_100_OUT);
    });

    const projectUnpricedChild = () =>
      mockGetSubagentUsage.mockImplementation(() =>
        Promise.resolve({
          children: {
            child: {
              byModel: {
                [CUSTOM_MODEL]: usageRow({ input: 0, output: 0 }, { hasUnknownCosts: true }),
              },
              workspaceCount: 1,
            },
          },
        })
      );

    it("prices open sub-agent usage with the loaded provider config", async () => {
      mockGetProvidersConfig.mockResolvedValueOnce(MAPPED_CUSTOM_CONFIG);
      recreateStore();
      projectUnpricedChild();
      await loadUsage("reprice-projection", BILLABLE_MODEL, usageRow({ input: 0, output: 1 }));

      expectCosts(
        store.getWorkspaceUsage("reprice-projection").subagentByModel?.[CUSTOM_MODEL],
        OPUS_COST_OF_1000_IN_100_OUT
      );
    });

    it("reprices open sub-agent usage when a provider config change maps its model", async () => {
      projectUnpricedChild();
      const workspaceId = "reprice-projection-after-mapping";
      await loadUsage(workspaceId, BILLABLE_MODEL, usageRow({ input: 0, output: 1 }));
      expect(store.getWorkspaceUsage(workspaceId).subagentByModel?.[CUSTOM_MODEL]).toMatchObject({
        hasUnknownCosts: true,
      });

      mockGetProvidersConfig.mockResolvedValueOnce(MAPPED_CUSTOM_CONFIG);
      providerConfigChanges.push(undefined);

      expect(
        await waitUntil(
          () =>
            store.getWorkspaceUsage(workspaceId).subagentByModel?.[CUSTOM_MODEL]?.input.cost_usd !==
            undefined
        )
      ).toBe(true);
      expectCosts(
        store.getWorkspaceUsage(workspaceId).subagentByModel?.[CUSTOM_MODEL],
        OPUS_COST_OF_1000_IN_100_OUT
      );
    });
  });

  describe("syncWorkspaces", () => {
    it("should add new workspaces", async () => {
      const metadata1 = makeWorkspaceMetadata("workspace-1", {
        name: "workspace-1",
        projectName: "project-1",
        projectPath: "/project-1",
        namedWorkspacePath: "/path/1",
      });

      const workspaceMap = new Map([[metadata1.id, metadata1]]);
      store.setActiveWorkspaceId(metadata1.id);
      store.syncWorkspaces(workspaceMap);

      // addWorkspace triggers async onChat subscription setup; wait until the
      // subscription attempt runs so startup threshold sync RPCs do not race this assertion.
      const deadline = Date.now() + 1_000;
      while (mockOnChat.mock.calls.length === 0 && Date.now() < deadline) {
        await tick(10);
      }

      // batchReplay: the store unpacks replay batches (#4868); replayWindow: it pages older rows
      // of the active epoch itself (#4961).
      expect(mockOnChat).toHaveBeenCalledWith(
        { workspaceId: "workspace-1", batchReplay: true, replayWindow: true },
        expect.anything()
      );
    });

    it("opens onChat without waiting on any other workspace RPC after activation", async () => {
      const workspaceId = "workspace-first-rpc";
      // Every other workspace.* RPC hangs. The compaction threshold is a persisted preference
      // the backend reads itself, so no round-trip may gate the subscription (the old startup
      // push serialized two RPCs ahead of onChat on every switch).
      const workspaceClient = mockClient.workspace as unknown as Record<string, unknown>;
      const restore: Array<() => void> = [];
      for (const [name, value] of Object.entries(workspaceClient)) {
        if (typeof value !== "function" || name === "onChat") continue;
        workspaceClient[name] = () => new Promise<never>(() => undefined);
        restore.push(() => {
          workspaceClient[name] = value;
        });
      }
      try {
        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => mockOnChat.mock.calls.length > 0, 1_000)).toBe(true);
      } finally {
        for (const undo of restore) undo();
      }
    });

    it("forwards a legacy auto-retry boolean once and drops it after the subscribe", async () => {
      const workspaceId = "workspace-auto-retry-forward";
      const autoRetryKey = getAutoRetryKey(workspaceId);
      global.window.localStorage.setItem(autoRetryKey, JSON.stringify(false));
      let storedAtSubscribe: string | null = "unread";
      // A plain function runs when the store calls onChat; a generator body would run later.
      mockOnChat.mockImplementation(((
        input?: { workspaceId: string },
        options?: { signal?: AbortSignal }
      ) => {
        if (input?.workspaceId === workspaceId) {
          storedAtSubscribe = global.window.localStorage.getItem(autoRetryKey);
        }
        // eslint-disable-next-line require-yield -- an open stream that never yields
        return (async function* () {
          await waitForAbortSignal(options?.signal);
        })();
      }) as unknown as Parameters<typeof mockOnChat.mockImplementation>[0]);

      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => mockOnChat.mock.calls.length > 0, 1_000)).toBe(true);

      expect(mockOnChat.mock.calls[0]?.[0]).toMatchObject({
        workspaceId,
        legacyAutoRetryEnabled: false,
        batchReplay: true,
        replayWindow: true,
      });
      // Still stored while the subscribe runs, so a failed subscribe can forward it again.
      expect(storedAtSubscribe).toBe("false");
      expect(await waitUntil(() => global.window.localStorage.getItem(autoRetryKey) === null)).toBe(
        true
      );
    });

    it("sanitizes malformed legacy auto-retry values before subscribing", async () => {
      const workspaceId = "workspace-auto-retry-sanitize";
      const autoRetryKey = getAutoRetryKey(workspaceId);
      global.window.localStorage.setItem(autoRetryKey, JSON.stringify("invalid-legacy-value"));

      createAndAddWorkspace(store, workspaceId);

      const deadline = Date.now() + 1_000;
      while (mockOnChat.mock.calls.length === 0 && Date.now() < deadline) {
        await tick(10);
      }

      expect(mockOnChat.mock.calls.length).toBeGreaterThan(0);
      const onChatInput = mockOnChat.mock.calls[0]?.[0] as {
        workspaceId?: string;
        legacyAutoRetryEnabled?: unknown;
      };

      expect(onChatInput.workspaceId).toBe(workspaceId);
      expect("legacyAutoRetryEnabled" in onChatInput).toBe(false);
      expect(global.window.localStorage.getItem(autoRetryKey)).toBeNull();
    });

    it("refreshes metadata for existing workspaces", () => {
      const metadata = makeWorkspaceMetadata("workspace-1");
      store.syncWorkspaces(new Map([[metadata.id, metadata]]));
      expect(store.getWorkspaceMetadata("workspace-1")?.pinnedAt).toBeUndefined();

      // Same workspace id, updated field (e.g. pinned after initial load).
      // Imperative readers like the pin keybind must see the fresh value.
      const pinned = { ...metadata, pinnedAt: "2026-01-01T00:00:00.000Z" };
      store.syncWorkspaces(new Map([[pinned.id, pinned]]));

      expect(store.getWorkspaceMetadata("workspace-1")?.pinnedAt).toBe("2026-01-01T00:00:00.000Z");
    });

    it("should remove deleted workspaces", () => {
      createAndAddWorkspace(
        store,
        "workspace-1",
        {
          name: "workspace-1",
          projectName: "project-1",
          projectPath: "/project-1",
          namedWorkspacePath: "/path/1",
        },
        false
      );

      // Sync with empty map (removes all workspaces)
      store.syncWorkspaces(new Map());

      // Should verify that the controller was aborted, but since we mock the implementation
      // we just check that the workspace was removed from internal state
      expect(store.getAggregator("workspace-1")).toBeUndefined();
    });
  });

  describe("getWorkspaceState", () => {
    it("should return initial state for newly added workspace", () => {
      createAndAddWorkspace(store, "new-workspace");
      const state = store.getWorkspaceState("new-workspace");

      expect(state).toMatchObject({
        messages: [],
        canInterrupt: false,
        isCompacting: false,
        loading: true, // loading because not caught up
        isHydratingTranscript: true,
        muxMessages: [],
        currentModel: null,
      });
      // Should have recency based on createdAt
      expect(state.recencyTimestamp).not.toBeNull();
    });

    it("should return cached state when values unchanged", () => {
      createAndAddWorkspace(store, "test-workspace");
      const state1 = store.getWorkspaceState("test-workspace");
      const state2 = store.getWorkspaceState("test-workspace");

      // Note: Currently the cache doesn't work because aggregator.getDisplayedMessages()
      // creates new arrays. This is acceptable for Phase 1 - React will still do
      // Object.is() comparison and skip re-renders for primitive values.
      // TODO: Optimize aggregator caching in Phase 2
      expect(state1).toEqual(state2);
      expect(state1.canInterrupt).toBe(state2.canInterrupt);
      expect(state1.loading).toBe(state2.loading);
    });
  });

  describe("stream starting state", () => {
    it("clears stale starting state when background workspace stops streaming", async () => {
      const activeWorkspaceId = "active-workspace-starting-state";
      const backgroundWorkspaceId = "background-workspace-starting-state";
      const streamingRecency = new Date("2024-01-11T00:00:00.000Z").getTime();
      const backgroundStreamingSnapshot: WorkspaceActivitySnapshot = {
        recency: streamingRecency,
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
      };

      let releaseStopSnapshot!: () => void;
      const stopSnapshotReady = new Promise<void>((resolve) => {
        releaseStopSnapshot = resolve;
      });

      mockActivityList.mockResolvedValue({
        [backgroundWorkspaceId]: backgroundStreamingSnapshot,
      });
      mockActivitySubscribe.mockImplementation(async function* (
        _input?: void,
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceActivityEvent, void, unknown> {
        await stopSnapshotReady;
        if (options?.signal?.aborted) {
          return;
        }

        yield {
          type: "activity" as const,
          workspaceId: backgroundWorkspaceId,
          activity: {
            ...backgroundStreamingSnapshot,
            recency: streamingRecency + 1,
            streaming: false,
          },
        };

        await waitForAbortSignal(options?.signal);
      });
      mockChatStreamFor(backgroundWorkspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await Promise.resolve();
        yield createUserMessageEvent("pending-start-message", "hello", 1, streamingRecency);
      });

      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, backgroundWorkspaceId);

      const sawStarting = await waitUntil(
        () => store.getWorkspaceState(backgroundWorkspaceId).isStreamStarting
      );
      expect(sawStarting).toBe(true);
      expect(store.getWorkspaceSidebarState(backgroundWorkspaceId).isStarting).toBe(true);

      createAndAddWorkspace(store, activeWorkspaceId);
      releaseStopSnapshot();

      const clearedStarting = await waitUntil(() => {
        const state = store.getWorkspaceState(backgroundWorkspaceId);
        const sidebarState = store.getWorkspaceSidebarState(backgroundWorkspaceId);
        return (
          state.pendingStreamStartTime === null &&
          state.isStreamStarting === false &&
          sidebarState.isStarting === false
        );
      });
      expect(clearedStarting).toBe(true);
    });

    it("clears stale starting state on reconnect when server has no active stream", async () => {
      const workspaceId = "stream-starting-reconnect-workspace";
      const otherWorkspaceId = "stream-starting-other-workspace";
      let subscriptionCount = 0;

      mockChatStreamFor(workspaceId, async function* () {
        subscriptionCount += 1;

        if (subscriptionCount === 1) {
          // Server issues a reconnect cursor on every caught-up; the client reuses
          // it verbatim, so the second subscription legitimately requests since.
          yield {
            type: "caught-up",
            historyReplayStatus: "complete",
            cursor: {
              history: {
                messageId: "reconnect-pending-start",
                historySequence: 1,
              },
            },
          };
          await Promise.resolve();
          yield createUserMessageEvent("reconnect-pending-start", "hello", 1, 1_000);
          return;
        }

        // Since replay re-sends the cursor-boundary row before caught-up.
        yield createUserMessageEvent("reconnect-pending-start", "hello", 1, 1_000);
        yield {
          type: "caught-up",
          historyReplayStatus: "complete",
          replay: "since",
          cursor: {
            history: {
              messageId: "reconnect-pending-start",
              historySequence: 1,
            },
          },
        };
      });

      createAndAddWorkspace(store, workspaceId);

      const sawStarting = await waitUntil(
        () => store.getWorkspaceState(workspaceId).isStreamStarting
      );
      expect(sawStarting).toBe(true);

      createAndAddWorkspace(store, otherWorkspaceId);
      store.setActiveWorkspaceId(workspaceId);

      const clearedStarting = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return subscriptionCount >= 2 && state.pendingStreamStartTime === null;
      });
      expect(clearedStarting).toBe(true);
      expect(store.getWorkspaceState(workspaceId).isStreamStarting).toBe(false);
    });

    it("stays in starting state when a streaming lifecycle event lands before the stream is interruptible", async () => {
      const workspaceId = "stream-starting-lifecycle-gap";

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await Promise.resolve();
        yield createUserMessageEvent("lifecycle-gap-user", "hello", 1, 1_000);
        await Promise.resolve();
        yield {
          type: "stream-lifecycle",
          workspaceId,
          phase: "streaming",
          hadAnyOutput: false,
        };
      });

      createAndAddWorkspace(store, workspaceId);

      const reachedGap = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.pendingStreamStartTime !== null &&
          !state.canInterrupt &&
          store.getAggregator(workspaceId)?.getStreamLifecycle()?.phase === "streaming"
        );
      });
      expect(reachedGap).toBe(true);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.canInterrupt).toBe(false);
      expect(state.isStreamStarting).toBe(true);
    });

    it("clears optimistic starting state on pre-stream abort", async () => {
      const workspaceId = "optimistic-pending-start-stream-abort";
      const requestedModel = "openai:gpt-4o-mini";
      let releaseAbort!: () => void;
      const abortReady = new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
        await abortReady;
        yield {
          type: "stream-abort",
          workspaceId,
          messageId: "optimistic-pending-start-stream-abort-msg",
          abortReason: "user",
          metadata: {},
        };
      });

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, requestedModel);

      const sawStarting = await waitUntil(
        () => store.getWorkspaceState(workspaceId).isStreamStarting
      );
      expect(sawStarting).toBe(true);

      releaseAbort();

      const clearedStarting = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return state.isStreamStarting === false;
      });
      expect(clearedStarting).toBe(true);
    });

    it("clears optimistic starting state after a second authoritative idle catch-up", async () => {
      const workspaceId = "optimistic-pending-start-idle-catch-up";
      const otherWorkspaceId = "optimistic-pending-start-idle-catch-up-other";
      const requestedModel = "openai:gpt-4o-mini";
      let subscriptionCount = 0;

      // Empty-history caught-ups carry no cursor, so every resubscribe legitimately
      // requests (and receives) a full replay; the server never reports since for a
      // full request.
      mockChatStreamFor(workspaceId, function* () {
        subscriptionCount += 1;
        yield {
          type: "caught-up",
          historyReplayStatus: "complete",
          replay: "full",
        };
      });

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, requestedModel);

      const keptStartingThroughFirstIdleCatchUp = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return subscriptionCount >= 1 && state.isStreamStarting === true;
      });
      expect(keptStartingThroughFirstIdleCatchUp).toBe(true);

      createAndAddWorkspace(store, otherWorkspaceId);
      store.setActiveWorkspaceId(workspaceId);

      const clearedStartingAfterSecondIdleCatchUp = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return subscriptionCount >= 2 && state.pendingStreamStartTime === null;
      });
      expect(clearedStartingAfterSecondIdleCatchUp).toBe(true);
      expect(store.getWorkspaceState(workspaceId).isStreamStarting).toBe(false);
    });

    it("ignores non-streaming activity snapshots while optimistic start awaits replay", async () => {
      const workspaceId = "optimistic-pending-start-activity-list";
      const requestedModel = "openai:gpt-4o-mini";
      let releaseCaughtUp!: () => void;
      const caughtUpReady = new Promise<void>((resolve) => {
        releaseCaughtUp = resolve;
      });

      mockActivityList.mockResolvedValue({
        [workspaceId]: {
          recency: 3_000,
          streaming: false,
          lastModel: requestedModel,
          lastThinkingLevel: null,
        },
      });
      recreateStore();
      mockChatStreamFor(workspaceId, async function* () {
        await caughtUpReady;
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, requestedModel);

      const keptStartingBeforeReplay = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return state.loading === true && state.isStreamStarting === true;
      });
      expect(keptStartingBeforeReplay).toBe(true);

      releaseCaughtUp();
    });

    it("surfaces buffered stream-start state before caught-up during hydration", async () => {
      const workspaceId = "buffered-stream-start-before-caught-up";
      const streamModel = "anthropic:claude-opus-4-6";
      const thinkingLevel = "high";
      let releaseCaughtUp!: () => void;
      const caughtUpReady = new Promise<void>((resolve) => {
        releaseCaughtUp = resolve;
      });

      mockChatStreamFor(workspaceId, async function* () {
        yield {
          type: "stream-start",
          workspaceId,
          messageId: "buffered-stream-start-message",
          model: streamModel,
          thinkingLevel,
          historySequence: 1,
          startTime: 1_000,
        };
        await caughtUpReady;
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);

      const showedStreamingStateDuringHydration = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.loading === true &&
          state.isHydratingTranscript === true &&
          state.canInterrupt === true &&
          state.currentModel === streamModel &&
          state.currentThinkingLevel === thinkingLevel
        );
      });
      expect(showedStreamingStateDuringHydration).toBe(true);
      expect(store.getWorkspaceState(workspaceId).messages).toHaveLength(0);

      releaseCaughtUp();
    });

    it("refreshes cached state when buffered stream-start arrives during hydration", async () => {
      const workspaceId = "buffered-stream-start-cache-bump";
      const streamModel = "anthropic:claude-opus-4-6";
      let releaseStreamStart!: () => void;
      const streamStartReady = new Promise<void>((resolve) => {
        releaseStreamStart = resolve;
      });
      let releaseCaughtUp!: () => void;
      const caughtUpReady = new Promise<void>((resolve) => {
        releaseCaughtUp = resolve;
      });

      mockChatStreamFor(workspaceId, async function* () {
        await streamStartReady;
        yield {
          type: "stream-start",
          workspaceId,
          messageId: "buffered-stream-start-cache-bump-message",
          model: streamModel,
          historySequence: 1,
          startTime: 1_000,
        };
        await caughtUpReady;
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);

      const initialState = store.getWorkspaceState(workspaceId);
      expect(initialState.loading).toBe(true);
      expect(initialState.canInterrupt).toBe(false);
      expect(initialState.currentModel).toBeNull();

      releaseStreamStart();

      const updatedStreamingState = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.loading === true &&
          state.isHydratingTranscript === true &&
          state.canInterrupt === true &&
          state.currentModel === streamModel
        );
      });
      expect(updatedStreamingState).toBe(true);

      releaseCaughtUp();
    });

    it("refreshes cached state when replayed stream-error clears buffered stream-start during hydration", async () => {
      const workspaceId = "buffered-stream-error-clears-stream-start";
      const streamModel = "anthropic:claude-opus-4-6";

      // No caught-up is sent: the replay stays in hydration, so stream events buffer.
      const send = openChat(workspaceId);
      recreateStore();
      await tick(0);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId: "buffered-stream-error-message",
        model: streamModel,
        historySequence: 1,
        startTime: 1_000,
      });

      const initialState = store.getWorkspaceState(workspaceId);
      expect(initialState.canInterrupt).toBe(true);
      expect(initialState.currentModel).toBe(streamModel);

      await send({
        type: "stream-error",
        messageId: "buffered-stream-error-message",
        error: "Mock replayed failure",
        errorType: "unknown",
        replay: true,
      });

      const clearedState = store.getWorkspaceState(workspaceId);
      expect(clearedState.canInterrupt).toBe(false);
    });

    it("routes live deltas through the keyed channel without bumping workspace state", async () => {
      const workspaceId = "fine-grained-deltas";
      const messageId = "stream-message";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId,
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send(caughtUpEvent());
      await send({
        type: "tool-call-start",
        workspaceId,
        messageId,
        toolCallId: "tool-1",
        toolName: "bash",
        args: {},
        tokens: 0,
        timestamp: 1,
      });

      // Count notifications through the public subscriptions React components use.
      const bump = mock(() => undefined);
      const unsubscribeWorkspace = store.subscribeKey(workspaceId, bump);
      const listener = mock(() => undefined);
      // A delta that adds a part creates a new display row, which only a
      // workspace bump can mount; within-part deltas stay row-local.
      const deltas: Array<{ event: WorkspaceChatMessage; createsRow: boolean }> = [
        {
          event: {
            type: "stream-delta",
            workspaceId,
            messageId,
            delta: "hello",
            tokens: 1,
            timestamp: 2,
          },
          createsRow: true,
        },
        {
          event: {
            type: "stream-delta",
            workspaceId,
            messageId,
            delta: " world",
            tokens: 1,
            timestamp: 3,
          },
          createsRow: false,
        },
        {
          event: {
            type: "reasoning-delta",
            workspaceId,
            messageId,
            delta: "thinking",
            tokens: 1,
            timestamp: 4,
          },
          createsRow: true,
        },
        {
          event: {
            type: "reasoning-delta",
            workspaceId,
            messageId,
            delta: " harder",
            tokens: 1,
            timestamp: 5,
          },
          createsRow: false,
        },
        {
          event: {
            type: "tool-call-delta",
            workspaceId,
            messageId,
            toolCallId: "tool-1",
            toolName: "bash",
            delta: { command: "echo hi" },
            tokens: 1,
            timestamp: 6,
          },
          createsRow: false,
        },
      ];

      const statsBump = mock(() => undefined);
      const unsubscribeStats = store.subscribeStreamingStats(workspaceId, statsBump);
      const trailingRowId = () => {
        const rows = store.getAggregator(workspaceId)!.getDisplayedMessages();
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          if ("historyId" in row && row.historyId === messageId) return row.id;
        }
        throw new Error("no displayed row for streaming message");
      };
      bump.mockClear();
      for (const { event, createsRow } of deltas) {
        listener.mockClear();
        bump.mockClear();
        statsBump.mockClear();
        if (createsRow) {
          await send(event);
          expect(bump).toHaveBeenCalled();
          expect(statsBump).toHaveBeenCalled();
        } else {
          const unsubscribeRow = store.subscribeStreamingMessage(
            workspaceId,
            trailingRowId(),
            listener
          );
          await send(event);
          expect(bump).not.toHaveBeenCalled();
          expect(listener).toHaveBeenCalledTimes(1);
          unsubscribeRow();
        }
      }

      await send({
        type: "reasoning-end",
        workspaceId,
        messageId,
      });
      expect(bump).toHaveBeenCalled();

      const streamingRow = store
        .getAggregator(workspaceId)!
        .getDisplayedMessages()
        .find((message) => message.type === "assistant" && message.historyId === messageId)!;
      expect(store.getStreamingMessage(workspaceId, streamingRow.id, messageId)).not.toBeNull();
      // Releasing the keyed channel notifies its row subscriber; nothing else does on stream-end.
      const releasedRow = mock(() => undefined);
      const liveRowId = trailingRowId();
      const unsubscribeLiveRow = store.subscribeStreamingMessage(
        workspaceId,
        liveRowId,
        releasedRow
      );

      await send(
        streamEndEvent(workspaceId, messageId, {
          parts: [{ type: "text", text: "hello world" }],
        })
      );
      // Terminal events release the keyed channel and stop overriding prop rows,
      // so transcript-level transforms (e.g. merged stream errors) survive.
      expect(releasedRow).toHaveBeenCalledTimes(1);
      expect(store.getStreamingMessage(workspaceId, streamingRow.id, messageId)).toBeNull();
      // Private on purpose: deletion (not a bump) is the leak guard, with no public observable.
      const { streamingMessageStore } = getInternal<{
        streamingMessageStore: { has: (key: string) => boolean };
      }>(store);
      expect(streamingMessageStore.has(`${workspaceId}\u0000${liveRowId}`)).toBe(false);
      unsubscribeLiveRow();
      unsubscribeStats();
      unsubscribeWorkspace();
    });

    it("mounts rows created by a second concurrent stream's deltas", async () => {
      const workspaceId = "concurrent-stream-deltas";
      const firstMessageId = "stream-message-1";
      const secondMessageId = "stream-message-2";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId: firstMessageId,
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send(caughtUpEvent());
      // Second stream starts while the first stream's context is still active
      // (its terminal event has not been processed yet).
      await send({
        type: "stream-start",
        workspaceId,
        messageId: secondMessageId,
        historySequence: 2,
        model: TEST_MODEL,
        startTime: 2,
      });

      const bump = mock(() => undefined);
      const unsubscribe = store.subscribeKey(workspaceId, bump);
      // The row-creating delta belongs to the newer stream; deriving the part
      // count from the older active-stream entry would skip the mount bump and
      // leave the new row hidden until the next structural event.
      await send({
        type: "stream-delta",
        workspaceId,
        messageId: secondMessageId,
        delta: "hello",
        tokens: 1,
        timestamp: 3,
      });
      expect(bump).toHaveBeenCalled();
      unsubscribe();

      // The live row lookup must accept any active message: keying it to the
      // first active-stream entry would return null for the newer stream's row
      // and leave it rendering a stale prop row between workspace bumps.
      const secondRow = store
        .getAggregator(workspaceId)!
        .getDisplayedMessages()
        .find((message) => "historyId" in message && message.historyId === secondMessageId)!;
      expect(store.getStreamingMessage(workspaceId, secondRow.id, secondMessageId)).not.toBeNull();
    });

    it("releases the keyed channel when a background activity stop clears the stream", async () => {
      const workspaceId = "keyed-channel-background-stop";
      const releaseActivityStop = mockBackgroundActivityTransition(
        workspaceId,
        createActivitySnapshot(10, { streaming: true }),
        [createActivitySnapshot(11, { streaming: false })]
      );
      const send = openChat(workspaceId);
      recreateStore();
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId: "msg-a",
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send(caughtUpEvent());
      await send({
        type: "stream-delta",
        workspaceId,
        messageId: "msg-a",
        delta: "a",
        tokens: 1,
        timestamp: 2,
      });
      const rows = store.getAggregator(workspaceId)!.getDisplayedMessages();
      const liveRow = rows.find((row) => row.type === "assistant" && row.historyId === "msg-a")!;
      const rowListener = mock(() => undefined);
      const unsubscribe = store.subscribeStreamingMessage(workspaceId, liveRow.id, rowListener);
      await send({
        type: "stream-delta",
        workspaceId,
        messageId: "msg-a",
        delta: "b",
        tokens: 1,
        timestamp: 3,
      });
      // The within-part delta opened the keyed channel for this row.
      expect(rowListener).toHaveBeenCalledTimes(1);

      // Background the workspace, then let activity report the stream stopped:
      // no terminal chat event ever arrives, so the activity path must release
      // the keyed channel (observable as a notification to the row subscriber).
      createAndAddWorkspace(store, "keyed-channel-foreground");
      expect(rowListener).toHaveBeenCalledTimes(1);
      releaseActivityStop();
      await tick(0);
      expect(rowListener).toHaveBeenCalledTimes(2);
      // Private on purpose: deletion (not a bump) is the leak guard, with no public observable.
      const { streamingMessageStore } = getInternal<{
        streamingMessageStore: { has: (key: string) => boolean };
      }>(store);
      expect(streamingMessageStore.has(`${workspaceId}\u0000${liveRow.id}`)).toBe(false);
      unsubscribe();
    });

    it("publishes the same accumulated text shown by the live channel", async () => {
      const workspaceId = "live-final-content";
      const messageId = "stream-message";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId,
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send(caughtUpEvent());
      for (const [delta, timestamp] of [
        ["hello", 2],
        [" world", 3],
      ] as const) {
        await send({ type: "stream-delta", workspaceId, messageId, delta, tokens: 1, timestamp });
      }

      const aggregator = store.getAggregator(workspaceId)!;
      const displayed = aggregator
        .getDisplayedMessages()
        .find((message) => message.type === "assistant" && message.historyId === messageId)!;
      const live = store.getStreamingMessage(workspaceId, displayed.id, messageId);
      expect(live?.type === "assistant" ? live.content : null).toBe("hello world");

      await send(
        streamEndEvent(workspaceId, messageId, {
          parts: [{ type: "text", text: "hello world" }],
        })
      );
      const published = aggregator
        .getDisplayedMessages()
        .find((message) => message.type === "assistant" && message.historyId === messageId);
      expect(published?.type === "assistant" ? published.content : null).toBe(
        live?.type === "assistant" ? live.content : null
      );
    });

    it("takes back a refused response's output when the rewind arrives while the history loads", async () => {
      const workspaceId = "rewind-during-replay";
      const stream = { workspaceId, messageId: "stream-message" };
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        ...stream,
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send({
        type: "stream-delta",
        ...stream,
        delta: "refused text",
        tokens: 1,
        timestamp: 2,
      });
      await send({ type: "stream-rewind", ...stream, fromTimestamp: 2, timestamp: 3 });
      await send({
        type: "stream-delta",
        ...stream,
        delta: "fallback answer",
        tokens: 1,
        timestamp: 4,
      });
      await send(caughtUpEvent());

      const shown = store
        .getAggregator(workspaceId)!
        .getDisplayedMessages()
        .flatMap((message) => (message.type === "assistant" ? [message.content] : []));
      expect(shown).toEqual(["fallback answer"]);
    });

    it("keeps split tool and text rows distinct on fine-grained updates", async () => {
      const workspaceId = "split-streaming-rows";
      const messageId = "stream-message";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId,
        historySequence: 1,
        model: TEST_MODEL,
        startTime: 1,
      });
      await send(caughtUpEvent());
      await send({
        type: "tool-call-start",
        workspaceId,
        messageId,
        toolCallId: "tool-1",
        toolName: "bash",
        args: { command: "ls" },
        tokens: 1,
        timestamp: 2,
      });
      await send({
        type: "tool-call-end",
        workspaceId,
        messageId,
        toolCallId: "tool-1",
        toolName: "bash",
        result: { output: "file.txt" },
        timestamp: 3,
      });
      await send({
        type: "stream-delta",
        workspaceId,
        messageId,
        delta: "summary",
        tokens: 1,
        timestamp: 4,
      });

      const displayed = store
        .getAggregator(workspaceId)!
        .getDisplayedMessages()
        .filter((message) => "historyId" in message && message.historyId === messageId);
      const tool = displayed.find((message) => message.type === "tool")!;
      const text = displayed.find((message) => message.type === "assistant")!;

      expect(store.getStreamingMessage(workspaceId, tool.id, messageId)?.type).toBe("tool");
      const liveText = store.getStreamingMessage(workspaceId, text.id, messageId);
      expect(liveText?.type === "assistant" ? liveText.content : null).toBe("summary");
    });

    it("invalidates streaming-stats cache on stream-error so subscribers don't see stale TPS", async () => {
      const workspaceId = "stream-error-invalidates-stats";
      const streamModel = "anthropic:claude-opus-4-6";

      const send = openChat(workspaceId);
      recreateStore();
      await tick(0);
      createAndAddWorkspace(store, workspaceId);

      // Open a stream and feed a delta so streaming stats become non-null.
      // stream events are buffered until a caught-up event flushes them onto
      // the aggregator, so we send caught-up before reading the live stats.
      const messageId = "stream-error-message";
      await send({
        type: "stream-start",
        workspaceId,
        messageId,
        model: streamModel,
        historySequence: 1,
        startTime: 1_000,
      });
      await send({
        type: "stream-delta",
        workspaceId,
        messageId,
        delta: "hello world ",
        tokens: 3,
        timestamp: 1_500,
      });
      await send({
        type: "caught-up",
        historyReplayStatus: "complete",
      });

      // Subscribe so stale-cache regression would surface as a missed bump.
      let notifications = 0;
      const unsubscribe = store.subscribeStreamingStats(workspaceId, () => {
        notifications += 1;
      });

      const before = store.getWorkspaceStreamingStats(workspaceId);
      expect(before).not.toBeNull();

      await send({
        type: "stream-error",
        messageId,
        error: "Mock provider failure",
        errorType: "network",
      });

      // The terminal stream-error must bump streamingStatsStore so listeners
      // re-read; once recomputed, getActiveStreamMessageId returns undefined
      // and the snapshot collapses to null. Without the bump, the cache would
      // keep returning `before` (stale TPS leaking into the next stream).
      expect(notifications).toBeGreaterThanOrEqual(1);
      const after = store.getWorkspaceStreamingStats(workspaceId);
      expect(after).toBeNull();

      unsubscribe();
    });

    it("invalidates streaming-stats cache on tool-call-start so the token count includes the tool's args", async () => {
      // A tool-call-start adds its input tokens to the live count. Without a bump, a subscriber
      // that read the stats before the event kept "~0 tokens" until the next delta, so a
      // transcript's token readout depended on whether React rendered between the two events.
      const workspaceId = "tool-call-start-invalidates-stats";
      const streamModel = "anthropic:claude-opus-4-6";

      const send = openChat(workspaceId);
      recreateStore();
      await tick(0);
      createAndAddWorkspace(store, workspaceId);

      const messageId = "tool-call-start-stats-message";
      await send({
        type: "stream-start",
        workspaceId,
        messageId,
        model: streamModel,
        historySequence: 1,
        startTime: 1_000,
      });
      await send({ type: "caught-up", historyReplayStatus: "complete" });

      let notifications = 0;
      const unsubscribe = store.subscribeStreamingStats(workspaceId, () => {
        notifications += 1;
      });
      expect(store.getWorkspaceStreamingStats(workspaceId)?.tokenCount).toBe(0);

      await send({
        type: "tool-call-start",
        workspaceId,
        messageId,
        toolCallId: "tool-call-start-stats-call",
        toolName: "task_await",
        args: { task_ids: ["task-a"], timeout_secs: 300 },
        tokens: 5,
        timestamp: 1_500,
      });

      expect(notifications).toBeGreaterThanOrEqual(1);
      expect(store.getWorkspaceStreamingStats(workspaceId)?.tokenCount).toBe(5);

      unsubscribe();
    });

    it("invalidates streaming-stats cache on stream-start so the new turn never displays the prior turn's TPS", async () => {
      // Repro for "Streaming TPS starts with stale value": reconnect / hydration
      // paths drop aggregator.activeStreams via clearActiveStreams() WITHOUT
      // bumping streamingStatsStore. If the next stream-start also doesn't bump,
      // useWorkspaceStreamingStats keeps returning the previous turn's cached
      // stats until the first delta of the new turn. The fix is to bump on
      // stream-start so every new turn forces a fresh recompute.
      const workspaceId = "stream-start-invalidates-stats";
      const streamModel = "anthropic:claude-opus-4-6";

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        if (options?.signal?.aborted) {
          yield { type: "caught-up", historyReplayStatus: "complete" };
        }
        await waitForAbortSignal(options?.signal);
      });

      recreateStore();
      await new Promise((resolve) => setTimeout(resolve, 0));
      createAndAddWorkspace(store, workspaceId);

      const rawStore = store as unknown as {
        handleChatMessage: (workspaceId: string, data: WorkspaceChatMessage) => void;
      };

      // Stream A: start + delta + caught-up so the streaming-stats cache is
      // populated with non-null stats reflecting A's TPS / token count.
      const messageIdA = "stream-a";
      rawStore.handleChatMessage(workspaceId, {
        type: "stream-start",
        workspaceId,
        messageId: messageIdA,
        model: streamModel,
        historySequence: 1,
        startTime: 1_000,
      });
      rawStore.handleChatMessage(workspaceId, {
        type: "stream-delta",
        workspaceId,
        messageId: messageIdA,
        delta: "hello world ",
        tokens: 3,
        timestamp: 1_500,
      });
      rawStore.handleChatMessage(workspaceId, {
        type: "caught-up",
        historyReplayStatus: "complete",
      });

      const beforeA = store.getWorkspaceStreamingStats(workspaceId);
      expect(beforeA).not.toBeNull();
      expect(beforeA?.tokenCount).toBe(3);

      // Simulate a reconnect / hydration path: aggregator.clearActiveStreams()
      // drops the active stream WITHOUT bumping streamingStatsStore (the four
      // call sites in WorkspaceStore that do this on caught-up / background
      // streaming-stop / activity-driven generation advance / addWorkspace).
      const aggregator = store.getAggregator(workspaceId);
      if (!aggregator) {
        throw new Error(`Missing aggregator for ${workspaceId}`);
      }
      aggregator.clearActiveStreams();

      // Pre-fix: no bump has happened, so the cached A-stats remain visible to
      // any subscriber that reads at this point — that's the literal "stale TPS"
      // the user sees during the new turn's first frames.
      expect(store.getWorkspaceStreamingStats(workspaceId)).toEqual(beforeA);

      // Subscribe so the missing stream-start bump would surface as a missed
      // notification on regression.
      let notifications = 0;
      const unsubscribe = store.subscribeStreamingStats(workspaceId, () => {
        notifications += 1;
      });

      // Stream B starts via the buffered handler. With the fix, this bumps
      // streamingStatsStore and the cache is invalidated.
      rawStore.handleChatMessage(workspaceId, {
        type: "stream-start",
        workspaceId,
        messageId: "stream-b",
        model: streamModel,
        historySequence: 2,
        startTime: 2_000,
      });

      expect(notifications).toBeGreaterThanOrEqual(1);

      // After stream-start, the cache must no longer reflect stream A. B has
      // received no deltas yet, so the recomputed stats are a fresh zeroed
      // snapshot — the important property is that A's stats are gone.
      expect(store.getWorkspaceStreamingStats(workspaceId)).toEqual({
        tokenCount: 0,
        tps: 0,
        charsPerSec: 0,
      });

      unsubscribe();
    });

    it("prefers buffered stream-start state over stale non-streaming activity during hydration", async () => {
      const workspaceId = "buffered-stream-start-over-activity";
      const staleActivityModel = "openai:gpt-4o-mini";
      const streamModel = "anthropic:claude-opus-4-6";
      const thinkingLevel = "high";
      let releaseCaughtUp!: () => void;
      const caughtUpReady = new Promise<void>((resolve) => {
        releaseCaughtUp = resolve;
      });

      mockActivityList.mockResolvedValue({
        [workspaceId]: {
          recency: 3_000,
          streaming: false,
          lastModel: staleActivityModel,
          lastThinkingLevel: null,
        },
      });
      recreateStore();
      await tick(0);

      mockChatStreamFor(workspaceId, async function* () {
        yield {
          type: "stream-start",
          workspaceId,
          messageId: "buffered-stream-start-over-activity-message",
          model: streamModel,
          thinkingLevel,
          historySequence: 1,
          startTime: 1_000,
        };
        await caughtUpReady;
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);

      const preferredBufferedStreamState = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.loading === true &&
          state.canInterrupt === true &&
          state.currentModel === streamModel &&
          state.currentThinkingLevel === thinkingLevel
        );
      });
      expect(preferredBufferedStreamState).toBe(true);

      releaseCaughtUp();
    });

    it("replays runtime-status before caught-up when switching back to a preparing workspace", async () => {
      const workspaceId = "stream-starting-runtime-status-replay";
      const otherWorkspaceId = "stream-starting-runtime-status-other";
      const startupDetail = "Checking workspace runtime...";
      let subscriptionCount = 0;
      let releaseSecondCaughtUp: (() => void) | undefined;

      mockChatStreamFor(workspaceId, async function* () {
        subscriptionCount += 1;

        if (subscriptionCount === 1) {
          yield { type: "caught-up", historyReplayStatus: "complete" };
          await Promise.resolve();
          yield {
            type: "stream-lifecycle",
            workspaceId,
            phase: "preparing",
            hadAnyOutput: false,
          };
          await Promise.resolve();
          yield {
            type: "runtime-status",
            workspaceId,
            phase: "starting",
            runtimeType: "ssh",
            detail: startupDetail,
          };
          return;
        }

        yield {
          type: "stream-lifecycle",
          workspaceId,
          phase: "preparing",
          hadAnyOutput: false,
        };
        await Promise.resolve();
        yield {
          type: "runtime-status",
          workspaceId,
          phase: "starting",
          runtimeType: "ssh",
          detail: startupDetail,
        };
        await new Promise<void>((resolve) => {
          releaseSecondCaughtUp = resolve;
        });
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);

      const sawInitialStartup = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return state.isStreamStarting && state.runtimeStatus?.detail === startupDetail;
      });
      expect(sawInitialStartup).toBe(true);

      createAndAddWorkspace(store, otherWorkspaceId);
      store.setActiveWorkspaceId(workspaceId);

      const replayedStartupBeforeCaughtUp = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          subscriptionCount >= 2 &&
          state.isStreamStarting &&
          state.runtimeStatus?.detail === startupDetail
        );
      });
      expect(replayedStartupBeforeCaughtUp).toBe(true);

      releaseSecondCaughtUp?.();

      const stayedVisibleAfterCaughtUp = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          !state.loading && state.isStreamStarting && state.runtimeStatus?.detail === startupDetail
        );
      });
      expect(stayedVisibleAfterCaughtUp).toBe(true);
    });

    it("keeps existing init logs visible while reconnect replay catches up", async () => {
      const workspaceId = "workspace-init-replay";
      const otherWorkspaceId = "workspace-init-other";
      const firstLine = "Preparing workspace...";
      const replayedLine = "Syncing repository over SSH...";
      let subscriptionCount = 0;
      let releaseSecondInitOutput: (() => void) | undefined;
      let releaseSecondCaughtUp: (() => void) | undefined;

      const getInitMessage = (): {
        state: ReturnType<WorkspaceStore["getWorkspaceState"]>;
        initMessage: Extract<DisplayedMessage, { type: "workspace-init" }> | undefined;
      } => {
        const state = store.getWorkspaceState(workspaceId);
        const initMessage = state.messages.find(
          (message): message is Extract<DisplayedMessage, { type: "workspace-init" }> =>
            message.type === "workspace-init"
        );
        return { state, initMessage };
      };

      mockChatStreamFor(workspaceId, async function* () {
        subscriptionCount += 1;

        if (subscriptionCount === 1) {
          yield { type: "caught-up", historyReplayStatus: "complete" };
          await Promise.resolve();
          yield {
            type: "init-start",
            hookPath: "/tmp/project/.mux/init",
            timestamp: 1_000,
          };
          await Promise.resolve();
          yield {
            type: "init-output",
            line: firstLine,
            isError: false,
            timestamp: 1_001,
          };
          yield { type: "init-progress", label: "Checkout", percent: 87, timestamp: 1_002 };
          return;
        }

        yield {
          type: "init-start",
          hookPath: "/tmp/project/.mux/init",
          timestamp: 1_000,
          replay: true,
        };
        yield {
          type: "init-output",
          line: firstLine,
          isError: false,
          timestamp: 1_001,
          replay: true,
        };
        await new Promise<void>((resolve) => {
          releaseSecondInitOutput = resolve;
        });
        yield {
          type: "init-output",
          line: replayedLine,
          isError: false,
          timestamp: 2_001,
          replay: true,
        };
        await new Promise<void>((resolve) => {
          releaseSecondCaughtUp = resolve;
        });
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);

      const sawInitialInit = await waitUntil(() => {
        const { state, initMessage } = getInitMessage();
        return (
          state.loading === false &&
          initMessage?.status === "running" &&
          initMessage.lines[0]?.line === firstLine &&
          initMessage.progress?.percent === 87
        );
      });
      expect(sawInitialInit).toBe(true);

      createAndAddWorkspace(store, otherWorkspaceId);
      store.setActiveWorkspaceId(workspaceId);

      const preservedReconnectInit = await waitUntil(() => {
        const { state, initMessage } = getInitMessage();
        return (
          subscriptionCount >= 2 &&
          state.loading === false &&
          state.isHydratingTranscript === false &&
          initMessage?.status === "running" &&
          initMessage.lines.length === 1 &&
          initMessage.lines[0]?.line === firstLine
        );
      });
      expect(preservedReconnectInit).toBe(true);

      releaseSecondInitOutput?.();

      const replayedTailVisibleBeforeCaughtUp = await waitUntil(() => {
        const { state, initMessage } = getInitMessage();
        return (
          subscriptionCount >= 2 &&
          releaseSecondCaughtUp !== undefined &&
          state.loading === false &&
          state.isHydratingTranscript === false &&
          initMessage?.status === "running" &&
          initMessage.lines.length === 2 &&
          initMessage.lines[0]?.line === firstLine &&
          initMessage.lines[1]?.line === replayedLine
        );
      });
      expect(replayedTailVisibleBeforeCaughtUp).toBe(true);

      releaseSecondCaughtUp?.();

      const stayedVisibleAfterCaughtUp = await waitUntil(() => {
        const { state, initMessage } = getInitMessage();
        return (
          !state.loading &&
          initMessage?.status === "running" &&
          initMessage.lines.length === 2 &&
          initMessage.lines[0]?.line === firstLine &&
          initMessage.lines[1]?.line === replayedLine
        );
      });
      expect(stayedVisibleAfterCaughtUp).toBe(true);
    });

    it("shows init progress on the coalesced bump without waiting for the aggregator throttle", async () => {
      const workspaceId = "workspace-init-progress-bump";
      let releaseProgress: (() => void) | undefined;
      const progressAtBump: Array<number | null> = [];

      const readInitProgress = (): number | null => {
        const initMessage = store
          .getWorkspaceState(workspaceId)
          .messages.find(
            (message): message is Extract<DisplayedMessage, { type: "workspace-init" }> =>
              message.type === "workspace-init"
          );
        return initMessage?.progress?.percent ?? null;
      };

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await Promise.resolve();
        yield { type: "init-start", hookPath: "/tmp/project", timestamp: 1_000 };
        await new Promise<void>((resolve) => {
          releaseProgress = resolve;
        });
        yield {
          type: "init-output",
          line: "Checking out files...",
          step: true,
          isError: false,
          timestamp: 1_001,
        };
        yield { type: "init-progress", label: "Updating files", percent: 87, timestamp: 1_002 };
      });

      createAndAddWorkspace(store, workspaceId);
      const unsubscribe = store.subscribeKey(workspaceId, () => {
        progressAtBump.push(readInitProgress());
      });
      try {
        // Reading state here caches the running card without progress, which is the
        // stale snapshot a later bump must not re-render.
        const sawRunningCard = await waitUntil(
          () => readInitProgress() === null && releaseProgress !== undefined
        );
        expect(sawRunningCard).toBe(true);
        progressAtBump.length = 0;

        releaseProgress?.();

        expect(await waitUntil(() => progressAtBump.length > 0)).toBe(true);
        expect(progressAtBump[0]).toBe(87);
      } finally {
        unsubscribe();
      }
    });

    it("active workspace still shows starting during legitimate startup gap", async () => {
      const workspaceId = "stream-starting-active-workspace";

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await Promise.resolve();
        yield createUserMessageEvent("active-pending-start", "hello", 1, 2_000);
      });

      createAndAddWorkspace(store, workspaceId);

      const sawStarting = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        const sidebarState = store.getWorkspaceSidebarState(workspaceId);
        return state.isStreamStarting === true && sidebarState.isStarting === true;
      });
      expect(sawStarting).toBe(true);
    });

    it("keeps optimistic starting state until buffered first-turn history finishes catching up", async () => {
      const workspaceId = "optimistic-pending-start-replay";
      const requestedModel = "openai:gpt-4o-mini";
      let releaseBufferedUser!: () => void;
      let releaseCaughtUp!: () => void;
      const bufferedUserReady = new Promise<void>((resolve) => {
        releaseBufferedUser = resolve;
      });
      const caughtUpReady = new Promise<void>((resolve) => {
        releaseCaughtUp = resolve;
      });

      mockChatStreamFor(workspaceId, async function* () {
        await bufferedUserReady;
        yield createUserMessageEvent("buffered-first-turn", "hello", 1, 2_750, requestedModel);
        await caughtUpReady;
        yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
      });

      createAndAddWorkspace(store, workspaceId);
      store.markPendingInitialSend(workspaceId, requestedModel);
      releaseBufferedUser();

      const keptStartingWhileBuffered = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.loading === true &&
          state.isStreamStarting === true &&
          state.pendingStreamModel === requestedModel
        );
      });
      expect(keptStartingWhileBuffered).toBe(true);

      releaseCaughtUp();

      const renderedBufferedHistoryAfterCaughtUp = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        return (
          state.loading === false &&
          state.isStreamStarting === false &&
          state.messages.some((message) => message.type === "user")
        );
      });
      expect(renderedBufferedHistoryAfterCaughtUp).toBe(true);
    });

    it("exposes the pending requested model in sidebar state during startup", async () => {
      const workspaceId = "stream-starting-pending-model-workspace";
      const requestedModel = "openai:gpt-4o-mini";

      mockChatStreamFor(workspaceId, async function* () {
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await Promise.resolve();
        yield createUserMessageEvent("pending-model-message", "hello", 1, 2_500, requestedModel);
      });

      createAndAddWorkspace(store, workspaceId);

      const sawPendingModel = await waitUntil(() => {
        const state = store.getWorkspaceState(workspaceId);
        const sidebarState = store.getWorkspaceSidebarState(workspaceId);
        return (
          state.isStreamStarting === true &&
          state.pendingStreamModel === requestedModel &&
          sidebarState.isStarting === true &&
          sidebarState.pendingStreamModel === requestedModel
        );
      });
      expect(sawPendingModel).toBe(true);
    });
  });

  describe("completed init replay", () => {
    it.each([
      { exitCode: 0, status: "success" },
      { exitCode: 1, status: "error" },
    ])(
      "never publishes a running init row while replaying a finished init (exit $exitCode)",
      async ({ exitCode, status }) => {
        const workspaceId = `completed-init-replay-${exitCode}`;
        let releaseCaughtUp!: () => void;
        const caughtUpReady = new Promise<void>((resolve) => {
          releaseCaughtUp = resolve;
        });
        const replayedInit: WorkspaceChatMessage[] = [
          {
            type: "init-start",
            hookPath: "/project",
            timestamp: 1_000,
            replay: true,
            completed: { exitCode, endTime: 4_500 },
          },
          {
            type: "init-output",
            line: "Preparing checkout",
            step: true,
            isError: false,
            timestamp: 2_000,
            lineNumber: 0,
            replay: true,
          },
          {
            type: "init-output",
            line: "Running hook",
            step: true,
            isError: false,
            timestamp: 2_001,
            lineNumber: 1,
            replay: true,
          },
          { type: "init-end", exitCode, timestamp: 4_500, replay: true },
        ];
        mockChatStreamFor(workspaceId, async function* () {
          for (const event of replayedInit) {
            yield event;
            await tick();
          }
          await caughtUpReady;
          yield { type: "caught-up", historyReplayStatus: "complete", replay: "full" };
        });

        const findInitRow = () =>
          store
            .getWorkspaceState(workspaceId)
            .messages.find((message) => message.type === "workspace-init");

        createAndAddWorkspace(store, workspaceId);
        const publishedStatuses: string[] = [];
        const unsubscribe = store.subscribeKey(workspaceId, () => {
          const init = findInitRow();
          if (init) publishedStatuses.push(init.status);
        });

        expect(
          await waitUntil(() => {
            const init = findInitRow();
            return init?.exitCode === exitCode && init.lines.length === 2;
          })
        ).toBe(true);
        expect(store.getWorkspaceState(workspaceId).isTranscriptCaughtUp).toBe(false);

        releaseCaughtUp();
        expect(
          await waitUntil(() => store.getWorkspaceState(workspaceId).isTranscriptCaughtUp)
        ).toBe(true);
        unsubscribe();

        expect(publishedStatuses.length).toBeGreaterThan(0);
        expect(publishedStatuses.every((published) => published === status)).toBe(true);
        expect(findInitRow()).toMatchObject({ status, exitCode, durationMs: 3_500 });
      }
    );
  });

  describe("history pagination", () => {
    it("initializes pagination from the oldest loaded history sequence on caught-up", async () => {
      const workspaceId = "history-pagination-workspace-1";

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        yield createHistoryMessageEvent("msg-newer", 5);
        await Promise.resolve();
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: true };
        await waitForAbortSignal(options?.signal);
      });

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.hasOlderHistory).toBe(true);
      expect(state.loadingOlderHistory).toBe(false);
    });

    it("does not infer older history from non-boundary sequences without server metadata", async () => {
      const workspaceId = "history-pagination-no-boundary";

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        yield createHistoryMessageEvent("msg-non-boundary", 5);
        await Promise.resolve();
        yield { type: "caught-up", historyReplayStatus: "complete" };
        await waitForAbortSignal(options?.signal);
      });

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.hasOlderHistory).toBe(false);
      expect(state.loadingOlderHistory).toBe(false);
    });

    it("loads older history and prepends it to the transcript", async () => {
      const workspaceId = "history-pagination-workspace-2";

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        yield createHistoryMessageEvent("msg-newer", 5);
        await Promise.resolve();
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: true };
        await waitForAbortSignal(options?.signal);
      });

      mockHistoryLoadMore.mockResolvedValueOnce({
        messages: [createHistoryMessageEvent("msg-older", 3)],
        nextCursor: null,
        hasOlder: false,
      });

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkspaceState(workspaceId).hasOlderHistory).toBe(true);

      await store.loadOlderHistory(workspaceId);

      expect(mockHistoryLoadMore).toHaveBeenCalledWith({
        workspaceId,
        cursor: {
          beforeHistorySequence: 5,
          beforeMessageId: "msg-newer",
        },
        windowed: true,
      });

      const state = store.getWorkspaceState(workspaceId);
      expect(state.hasOlderHistory).toBe(false);
      expect(state.loadingOlderHistory).toBe(false);
      expect(state.muxMessages.map((message) => message.id)).toEqual(["msg-older", "msg-newer"]);
    });

    it("shows older assistant turns in prompt-cache health after loading an older page", async () => {
      const workspaceId = "history-pagination-cache-health";
      const assistantTurn = (id: string, historySequence: number): WorkspaceChatMessage => ({
        type: "message",
        id,
        role: "assistant",
        parts: [{ type: "text", text: id }],
        metadata: {
          historySequence,
          timestamp: historySequence,
          model: "anthropic:claude-sonnet-5-5",
          usage: { inputTokens: 2_000, outputTokens: 10, totalTokens: 2_010 },
          providerMetadata: { anthropic: { cacheCreationInputTokens: 1_500 } },
        },
      });

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        yield assistantTurn("newer-turn", 5);
        await Promise.resolve();
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: true };
        await waitForAbortSignal(options?.signal);
      });
      mockHistoryLoadMore.mockResolvedValueOnce({
        messages: [assistantTurn("older-turn", 3)],
        nextCursor: null,
        hasOlder: false,
      });

      createAndAddWorkspace(store, workspaceId);
      await tick(10);
      const turnIds = () =>
        (store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? []).map(
          (turn) => turn.messageId
        );
      expect(turnIds()).toEqual(["newer-turn"]);

      await store.loadOlderHistory(workspaceId);

      expect(turnIds()).toEqual(["newer-turn", "older-turn"]);
    });

    it("exposes loadingOlderHistory while requests are in flight and ignores concurrent loads", async () => {
      const workspaceId = "history-pagination-workspace-3";

      mockOnChat.mockImplementation(async function* (
        _input?: { workspaceId: string; mode?: unknown },
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        yield createHistoryMessageEvent("msg-newer", 5);
        await Promise.resolve();
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: true };
        await waitForAbortSignal(options?.signal);
      });

      let resolveLoadMore: ((value: LoadMoreResponse) => void) | undefined;

      const loadMorePromise = new Promise<LoadMoreResponse>((resolve) => {
        resolveLoadMore = resolve;
      });
      mockHistoryLoadMore.mockReturnValueOnce(loadMorePromise);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const firstLoad = store.loadOlderHistory(workspaceId);
      expect(store.getWorkspaceState(workspaceId).loadingOlderHistory).toBe(true);

      const secondLoad = store.loadOlderHistory(workspaceId);
      expect(mockHistoryLoadMore).toHaveBeenCalledTimes(1);

      resolveLoadMore?.({
        messages: [],
        nextCursor: null,
        hasOlder: false,
      });

      await firstLoad;
      await secondLoad;

      const state = store.getWorkspaceState(workspaceId);
      expect(state.loadingOlderHistory).toBe(false);
      expect(state.hasOlderHistory).toBe(false);
    });

    it("an onChat attempt that ends clears the older-history spinner and keeps the cursor", async () => {
      const workspaceId = "history-pagination-attempt-end";
      const attempts = Array.from({ length: 2 }, () =>
        createControllableAsyncIterable<WorkspaceChatMessage>()
      );
      let subscriptions = 0;
      mockOnChat.mockImplementation(async function* (input, options) {
        if (input?.workspaceId !== workspaceId) {
          await waitForAbortSignal(options?.signal);
          return;
        }
        const events = attempts[subscriptions++];
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
      // The load never answers: only the attempt's end can clear the spinner.
      mockHistoryLoadMore.mockReturnValueOnce(new Promise<LoadMoreResponse>(() => undefined));
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => subscriptions === 1)).toBe(true);
      attempts[0].push(createHistoryMessageEvent("msg-newer", 5));
      attempts[0].push({
        type: "caught-up",
        historyReplayStatus: "complete",
        hasOlderHistory: true,
      });
      expect(await waitUntil(() => store.getWorkspaceState(workspaceId).isTranscriptCaughtUp)).toBe(
        true
      );
      const pendingLoad = store.loadOlderHistory(workspaceId);
      expect(pendingLoad).toBeInstanceOf(Promise);
      expect(store.getWorkspaceState(workspaceId).loadingOlderHistory).toBe(true);

      attempts[0].close();
      expect(await waitUntil(() => !store.getWorkspaceState(workspaceId).loadingOlderHistory)).toBe(
        true
      );
      // Reconnect retries keep pagination: a since caught-up omits hasOlderHistory.
      expect(store.getWorkspaceState(workspaceId).hasOlderHistory).toBe(true);
      mockChatScript([], { keepOpen: true });
    });

    it("ignores stale load-more responses after pagination state changes", async () => {
      const workspaceId = "history-pagination-stale-response";
      const send = openChat(workspaceId);

      let resolveLoadMore: ((value: LoadMoreResponse) => void) | undefined;
      const loadMorePromise = new Promise<LoadMoreResponse>((resolve) => {
        resolveLoadMore = resolve;
      });
      mockHistoryLoadMore.mockReturnValueOnce(loadMorePromise);

      createAndAddWorkspace(store, workspaceId);
      await send(createHistoryMessageEvent("msg-newer", 5), {
        type: "caught-up",
        historyReplayStatus: "complete",
        hasOlderHistory: true,
      });

      const loadOlderPromise = store.loadOlderHistory(workspaceId);
      expect(store.getWorkspaceState(workspaceId).loadingOlderHistory).toBe(true);

      // A live compaction boundary resets pagination while the load is in flight.
      await send({
        type: "message",
        id: "live-compaction-summary",
        role: "assistant",
        parts: [{ type: "text", text: "Compacted summary" }],
        metadata: {
          historySequence: 6,
          timestamp: 6,
          compacted: "idle",
          compactionBoundary: true,
          compactionEpoch: 1,
        },
      });

      resolveLoadMore?.({
        messages: [createHistoryMessageEvent("msg-stale-older", 3)],
        nextCursor: {
          beforeHistorySequence: 3,
          beforeMessageId: "msg-stale-older",
        },
        hasOlder: true,
      });

      await loadOlderPromise;

      const state = store.getWorkspaceState(workspaceId);
      // The boundary pruned older rows; the stale page must not be merged back in, and
      // pagination now follows the boundary (older history before it) rather than the page.
      expect(state.muxMessages.map((message) => message.id)).toEqual(["live-compaction-summary"]);
      expect(state.hasOlderHistory).toBe(true);
      expect(state.loadingOlderHistory).toBe(false);

      // hasOlder is true either way, so the next load's cursor proves which state won.
      await store.loadOlderHistory(workspaceId);
      expect(mockHistoryLoadMore).toHaveBeenLastCalledWith({
        workspaceId,
        cursor: { beforeHistorySequence: 6, beforeMessageId: "live-compaction-summary" },
        windowed: true,
      });
    });
  });

  // A whole message that arrives live, after catch-up, updates every view that reads whole
  // messages: the draft's pending sends, the last prompt, usage and the recency order.
  describe("live whole messages after catch-up", () => {
    it("resolves the draft send and refreshes prompt, usage and recency", async () => {
      const workspaceId = "live-user-message";
      const send = openChat(workspaceId);
      const onSendEvent = spyOn(getDraftStore(), "onSendEvent");
      try {
        createAndAddWorkspace(store, workspaceId);
        await send(createHistoryMessageEvent("msg-1", 1), caughtUpEvent());
        const promptListener = mock(() => undefined);
        const usageListener = mock(() => undefined);
        const recencyListener = mock(() => undefined);
        store.subscribeLastUserPrompt(workspaceId, promptListener);
        store.subscribeUsage(workspaceId, usageListener);
        store.subscribeDerived(recencyListener);

        // Newer than the workspace's createdAt (now), so the recency order moves.
        const timestamp = Date.now() + 60_000;
        await send({
          type: "message",
          id: "msg-2",
          role: "user",
          parts: [{ type: "text", text: "live prompt" }],
          metadata: { historySequence: 2, timestamp, sendIds: ["send-1"] },
        });

        expect(onSendEvent).toHaveBeenCalledWith(workspaceId, ["send-1"]);
        expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe("live prompt");
        expect(promptListener).toHaveBeenCalled();
        expect(usageListener).toHaveBeenCalled();
        expect(recencyListener).toHaveBeenCalled();
        expect(store.getWorkspaceRecency()[workspaceId]).toBe(timestamp);
      } finally {
        onSendEvent.mockRestore();
      }
    });

    it("resets pagination for a compaction summary without a boundary flag", async () => {
      const workspaceId = "live-compaction-summary-metadata";
      const send = openChat(workspaceId);
      let resolveLoadMore: ((value: LoadMoreResponse) => void) | undefined;
      mockHistoryLoadMore.mockReturnValueOnce(
        new Promise<LoadMoreResponse>((resolve) => {
          resolveLoadMore = resolve;
        })
      );
      createAndAddWorkspace(store, workspaceId);
      await send(createHistoryMessageEvent("msg-newer", 5), {
        type: "caught-up",
        historyReplayStatus: "complete",
        hasOlderHistory: true,
      });
      const loadOlder = store.loadOlderHistory(workspaceId);

      await send({
        type: "message",
        id: "live-summary",
        role: "assistant",
        parts: [{ type: "text", text: "Compacted summary" }],
        metadata: {
          historySequence: 6,
          timestamp: 6,
          muxMetadata: { type: "compaction-summary" },
        },
      });
      resolveLoadMore?.({
        messages: [createHistoryMessageEvent("msg-stale-older", 3)],
        nextCursor: { beforeHistorySequence: 3, beforeMessageId: "msg-stale-older" },
        hasOlder: true,
      });
      await loadOlder;

      // The refreshed pagination makes the in-flight page stale, so it is not merged.
      expect(
        store.getWorkspaceState(workspaceId).muxMessages.map((message) => message.id)
      ).not.toContain("msg-stale-older");
    });
  });

  describe("windowed replay (#4961)", () => {
    const workspaceId = "windowed-replay";
    type ChatAttempt = ControllableAsyncIterable<WorkspaceChatMessage>;
    let attempts: ChatAttempt[];
    const seed = {
      todos: [{ content: "written before the window", status: "in_progress" as const }],
      assistedReview: [{ path: "src/pinned.ts" }],
    };
    const state = () => store.getWorkspaceState(workspaceId);
    const ids = () => state().muxMessages.map((message) => message.id);
    const aggregator = () => store.getAggregator(workspaceId)!;
    const initRow = () => state().messages.find((message) => message.type === "workspace-init");

    beforeEach(() => {
      attempts = [];
      mockOnChat.mockImplementation(async function* (_input, options) {
        const events = createControllableAsyncIterable<WorkspaceChatMessage>();
        attempts.push(events);
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
    });

    /** Wait for the n-th (1-based) onChat attempt; the previous one is closed to reconnect. */
    const attempt = async (ordinal: number): Promise<ChatAttempt> => {
      if (ordinal === 1) createAndAddWorkspace(store, workspaceId);
      else attempts[ordinal - 2].close();
      expect(await waitUntil(() => attempts.length >= ordinal)).toBe(true);
      return attempts[ordinal - 1];
    };

    /** Land a full caught-up for rows `sequences` (the window) on `events`. */
    async function fullReplay(
      events: ChatAttempt,
      sequences: number[],
      extra: Partial<ChatEvent<"caught-up">> = {}
    ): Promise<void> {
      for (const sequence of sequences) {
        events.push(createHistoryMessageEvent(`h${sequence}`, sequence));
      }
      const newest = sequences[sequences.length - 1];
      events.push(
        caughtUpEvent({
          replay: "full",
          hasOlderHistory: sequences[0] > 0,
          cursor: {
            history: {
              messageId: `h${newest}`,
              historySequence: newest,
              oldestHistorySequence: sequences[0],
            },
          },
          ...extra,
        })
      );
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
    }

    it("stops stale audio on reconnect but speaks fresh deltas of the resumed reply", async () => {
      const first = await attempt(1);
      await fullReplay(first, [1]);
      const { spoken, unsubscribe } = captureSpeech(workspaceId);
      const messageId = "live";
      const delta = (text: string, timestamp: number): ChatEvent<"stream-delta"> => ({
        type: "stream-delta",
        workspaceId,
        messageId,
        delta: text,
        tokens: 1,
        timestamp,
      });
      first.push(streamStartEvent(workspaceId, messageId, { historySequence: 2, startTime: 100 }));
      first.push(delta("before", 101));
      expect(await waitUntil(() => spoken.length === 1)).toBe(true);
      const retry = await attempt(2);
      retry.push(createHistoryMessageEvent("h1", 1));
      retry.push(
        streamStartEvent(workspaceId, messageId, {
          historySequence: 2,
          startTime: 100,
          replay: true,
        })
      );
      retry.push({ ...delta("missed", 102), replay: true });
      retry.push(sinceCaughtUpEvent(1, "h1", { messageId, lastTimestamp: 102 }));
      retry.push(delta("after", 103));
      retry.push(streamEndEvent(workspaceId, messageId));
      expect(await waitUntil(() => state().isTranscriptCaughtUp && !state().canInterrupt)).toBe(
        true
      );
      expect(spoken).toEqual(["before", "stop", "after", "flush"]);
      unsubscribe();
    });

    it("shows the seed's todos and pins, keeps them on since, and drops them on a full replay without one", async () => {
      await fullReplay(await attempt(1), [100, 101], { windowSeed: seed });
      expect(aggregator().getCurrentTodos()).toEqual(seed.todos);
      expect(aggregator().getAssistedReviewHunks()).toEqual(seed.assistedReview);

      const since = await attempt(2);
      since.push(createHistoryMessageEvent("h101", 101));
      since.push(sinceCaughtUpEvent(101, "h101"));
      expect(await waitUntil(() => state().isTranscriptCaughtUp)).toBe(true);
      expect(aggregator().getCurrentTodos()).toEqual(seed.todos);
      expect(aggregator().getAssistedReviewHunks()).toEqual(seed.assistedReview);

      // A window that reached the epoch start carries no seed: nothing may survive from the old one.
      await fullReplay(await attempt(3), [0, 1], { downgradeReason: "outside-window" });
      expect(aggregator().getCurrentTodos()).toEqual([]);
      expect(aggregator().getAssistedReviewHunks()).toEqual([]);
    });

    it.each(["fingerprint-mismatch", "outside-window"] as const)(
      "a downgrade (%s) after paging holds exactly the new window",
      async (downgradeReason) => {
        await fullReplay(await attempt(1), [100, 101], { windowSeed: seed });
        mockHistoryLoadMore.mockResolvedValueOnce({
          messages: [createHistoryMessageEvent("h98", 98), createHistoryMessageEvent("h99", 99)],
          nextCursor: { beforeHistorySequence: 98, beforeMessageId: "h98" },
          hasOlder: true,
        });
        expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");
        expect(ids()).toEqual(["h98", "h99", "h100", "h101"]);

        await fullReplay(await attempt(2), [102, 103], { windowSeed: seed, downgradeReason });
        expect(ids()).toEqual(["h102", "h103"]);
        expect(state().hasOlderHistory).toBe(true);
        mockHistoryLoadMore.mockClear();
        await store.loadOlderHistory(workspaceId);
        expect(mockHistoryLoadMore.mock.calls[0]?.[0]).toMatchObject({
          cursor: { beforeHistorySequence: 102, beforeMessageId: "h102" },
        });
      }
    );

    it.each([
      {
        name: "the start of history",
        page: (): LoadMoreResponse => ({
          messages: [createHistoryMessageEvent("h0", 0)],
          nextCursor: null,
          hasOlder: false,
        }),
      },
      {
        name: "the epoch's boundary row",
        page: (): LoadMoreResponse => ({
          messages: [
            {
              type: "message",
              id: "boundary",
              role: "assistant",
              parts: [{ type: "text", text: "Compacted summary" }],
              metadata: {
                historySequence: 50,
                timestamp: 500,
                compacted: "idle",
                compactionBoundary: true,
                compactionEpoch: 1,
              },
            },
            createHistoryMessageEvent("h51", 51),
          ],
          nextCursor: { beforeHistorySequence: 50, beforeMessageId: "boundary" },
          hasOlder: true,
        }),
      },
    ])("hides a finished init card until a page loads $name", async ({ page }) => {
      const events = await attempt(1);
      events.push({
        type: "init-start",
        hookPath: "/project",
        timestamp: 1_000,
        replay: true,
        completed: { exitCode: 0, endTime: 2_000 },
      });
      events.push({ type: "init-end", exitCode: 0, timestamp: 2_000, replay: true });
      await fullReplay(events, [100, 101], { windowSeed: seed });
      // The window starts mid-epoch: the first loaded user row is not the transcript's first.
      expect(initRow()).toBeUndefined();

      mockHistoryLoadMore.mockResolvedValueOnce(page());
      expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");
      expect(initRow()).toMatchObject({ status: "success" });

      // A transcript refresh drops the paged rows below the floor: the card hides again.
      const aggregator = store.getAggregator(workspaceId)!;
      expect(aggregator.discardMessagesBelowSequence(100)).toBeGreaterThan(0);
      const displayed = aggregator.getDisplayedMessages();
      expect(displayed.some((message) => message.type === "workspace-init")).toBe(false);
    });

    it("jumps to a timeline target within the page budget, and reports a farther one as not loaded without an unbounded page", async () => {
      // 14,000 rows: the window (<=2,000) plus 10 windowed pages (<=1,000 each) cannot reach m2.
      const rows = Array.from({ length: 14_000 }, (_, i) =>
        createMuxMessage(`m${i}`, i % 2 === 0 ? "user" : "assistant", `text ${i}`, {
          timestamp: i,
        })
      );
      const h = await createAgentSessionHarness({
        workspaceId,
        aiServiceOverrides: {
          getStreamInfo: () => undefined,
          replayStream: () => Promise.resolve(),
        },
        initStateManagerOverrides: { replayInit: () => Promise.resolve() },
      });
      try {
        expect((await h.historyService.appendManyToHistory(workspaceId, rows)).success).toBe(true);
        const workspaceService = createWorkspaceServiceForTest({
          config: h.config,
          historyService: h.historyService,
        });
        const context = {
          workspaceService: { getOrCreateSession: () => h.session },
        } as unknown as ORPCContext;
        mockOnChat.mockImplementation(async function* (input, options) {
          yield* subscribeWorkspaceChat(
            context,
            input as Parameters<typeof subscribeWorkspaceChat>[1],
            options?.signal,
            { validateOutput: true }
          );
        });
        mockHistoryLoadMore.mockImplementation((input) =>
          workspaceService.getHistoryLoadMore(input!.workspaceId, input!.cursor, {
            windowed: input!.windowed === true,
          })
        );

        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => state().isTranscriptCaughtUp, 10_000)).toBe(true);
        const reveal = (messageId: string) =>
          revealTimelineTarget({
            workspaceId,
            getTarget: () => ({ messageId }),
            workspaceStore: store,
            pinTarget: () => undefined,
          });

        expect(await reveal("m10500")).toBe("revealed");
        expect(ids()).toContain("m10500");

        mockHistoryLoadMore.mockClear();
        expect(await reveal("m2")).toBe("not-loaded");
        expect(ids()).not.toContain("m2");
        // Bounded pages only: never one request for the rest of the epoch.
        const calls = mockHistoryLoadMore.mock.calls;
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.length).toBeLessThanOrEqual(10);
        expect(calls.every(([input]) => input?.windowed === true)).toBe(true);
      } finally {
        store.dispose();
        await h.session.dispose();
        await h.cleanup();
      }
    });

    it("pages a windowed replay back to the start through the real backend, falling back once when not pageable", async () => {
      // One turn longer than a windowed page sits right before the window's turns, so the page
      // that reaches it is not pageable and must fall back to today's unbounded page.
      const rows = Array.from({ length: 3_600 }, (_, i) =>
        createMuxMessage(
          `m${i}`,
          i === 0 || (i > 1_500 && i % 2 === 0) ? "user" : "assistant",
          `text ${i}`,
          { timestamp: i }
        )
      );
      const h = await createAgentSessionHarness({
        workspaceId,
        aiServiceOverrides: {
          getStreamInfo: () => undefined,
          replayStream: () => Promise.resolve(),
        },
        initStateManagerOverrides: { replayInit: () => Promise.resolve() },
      });
      try {
        expect((await h.historyService.appendManyToHistory(workspaceId, rows)).success).toBe(true);
        const workspaceService = createWorkspaceServiceForTest({
          config: h.config,
          historyService: h.historyService,
        });
        const context = {
          workspaceService: { getOrCreateSession: () => h.session },
        } as unknown as ORPCContext;
        mockOnChat.mockImplementation(async function* (input, options) {
          // validateOutput: as the onChat procedure calls it (it gates replayWindow/batchReplay).
          yield* subscribeWorkspaceChat(
            context,
            input as Parameters<typeof subscribeWorkspaceChat>[1],
            options?.signal,
            { validateOutput: true }
          );
        });
        mockHistoryLoadMore.mockImplementation((input) =>
          workspaceService.getHistoryLoadMore(input!.workspaceId, input!.cursor, {
            windowed: input!.windowed === true,
          })
        );

        createAndAddWorkspace(store, workspaceId);
        expect(await waitUntil(() => state().isTranscriptCaughtUp, 10_000)).toBe(true);
        expect(ids().length).toBeLessThan(rows.length);

        let pages = 0;
        while ((await store.loadOlderHistory(workspaceId)) === "loaded") pages++;
        expect(pages).toBeGreaterThan(1);
        expect(ids()).toEqual(rows.map((message) => message.id));
        const unwindowed = mockHistoryLoadMore.mock.calls.filter(([input]) => !input?.windowed);
        expect(unwindowed).toHaveLength(1);
      } finally {
        store.dispose();
        await h.session.dispose();
        await h.cleanup();
      }
    });

    it("keeps a running init card visible while the window misses the epoch start", async () => {
      const events = await attempt(1);
      events.push({ type: "init-start", hookPath: "/project", timestamp: 1_000 });
      await fullReplay(events, [100, 101], { windowSeed: seed });
      expect(initRow()).toMatchObject({ status: "running" });
    });
  });

  describe("activity fallbacks", () => {
    it("recounts active goals once per bulk list, including removals and preserved live goals", () => {
      resetStore();
      // Private on purpose: the recount-per-list budget (not the count) is the guarded
      // behavior, and the skip-set merge has no deterministic public trigger.
      const internal = getInternal<{
        applyWorkspaceActivityList: (
          snapshots: Record<string, WorkspaceActivitySnapshot>,
          skipWorkspaceIds?: ReadonlySet<string>
        ) => void;
        refreshActiveGoalCount: () => void;
      }>(store);
      const recount = spyOn(internal, "refreshActiveGoalCount");
      const snapshot = (
        status: "active" | "paused",
        pendingPersistence = false
      ): WorkspaceActivitySnapshot => ({
        recency: 1_000,
        streaming: false,
        lastModel: null,
        lastThinkingLevel: null,
        goal: {
          goalId: "00000000-0000-4000-8000-000000000001",
          status,
          objective: "Finish the task",
          budgetCents: null,
          costCents: 0,
          turnsUsed: 0,
          turnCap: null,
          startedAtMs: 1_000,
          ...(pendingPersistence ? { pendingPersistence: true } : {}),
        },
      });
      internal.applyWorkspaceActivityList({
        ...Object.fromEntries(
          Array.from({ length: 500 }, (_, i) => ["goal-" + i, snapshot("active")])
        ),
        paused: snapshot("paused"),
        pending: snapshot("active", true),
      });
      expect(store.getActiveGoalCount()).toBe(500);
      expect(recount).toHaveBeenCalledTimes(1);

      recount.mockClear();
      internal.applyWorkspaceActivityList(
        { "goal-0": snapshot("paused"), added: snapshot("active") },
        new Set(["goal-0", "goal-1"])
      );
      expect(store.getActiveGoalCount()).toBe(3);
      expect(recount).toHaveBeenCalledTimes(1);

      recount.mockClear();
      internal.applyWorkspaceActivityList({});
      expect(store.getActiveGoalCount()).toBe(0);
      expect(recount).toHaveBeenCalledTimes(1);
      recount.mockRestore();
    });

    it("tracks active goals across workspace activity snapshots", async () => {
      const makeSnapshot = (
        workspaceId: string,
        status: "active" | "paused",
        options: { pendingPersistence?: boolean } = {}
      ): WorkspaceActivitySnapshot => ({
        recency: 1_000,
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        goal: {
          goalId: `00000000-0000-4000-8000-${workspaceId.padStart(12, "0")}`,
          status,
          objective: `Goal ${workspaceId}`,
          budgetCents: null,
          costCents: 0,
          turnsUsed: 0,
          turnCap: null,
          startedAtMs: 1_000,
          ...(options.pendingPersistence === true ? { pendingPersistence: true } : {}),
        },
      });
      mockActivityList.mockResolvedValue({
        "1": makeSnapshot("1", "active"),
        "2": makeSnapshot("2", "active"),
        "3": makeSnapshot("3", "active"),
        "4": makeSnapshot("4", "active"),
        pending: makeSnapshot("6", "active", { pendingPersistence: true }),
        paused: makeSnapshot("5", "paused"),
      });
      recreateStore();

      await tick(0);

      expect(store.getActiveGoalCount()).toBe(4);
    });

    it("merges transient goal patches without replaying stale activity fields", () => {
      const workspaceId = "transient-goal-patch";
      createAndAddWorkspace(store, workspaceId, { createdAt: new Date(0).toISOString() }, false);
      const storeAccess = store as unknown as {
        applyWorkspaceActivitySnapshot: (
          workspaceId: string,
          snapshot: WorkspaceActivitySnapshot | null
        ) => void;
      };
      const persistedSnapshot: WorkspaceActivitySnapshot = {
        recency: 2_000,
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        goal: {
          goalId: "00000000-0000-4000-8000-000000000101",
          status: "active",
          objective: "Persisted goal",
          budgetCents: null,
          costCents: 0,
          turnsUsed: 0,
          turnCap: null,
          startedAtMs: 1_000,
        },
      };

      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, persistedSnapshot);
      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, {
        ...persistedSnapshot,
        streaming: true,
        recency: 1_000,
        transientGoalOnly: true,
        goal: {
          ...persistedSnapshot.goal!,
          goalId: "00000000-0000-4000-8000-000000000102",
          objective: "Queued replacement",
          pendingPersistence: true,
        },
      });

      const state = store.getWorkspaceState(workspaceId);
      expect(state.canInterrupt).toBe(false);
      expect(state.recencyTimestamp).toBe(2_000);
      expect(state.goal).toMatchObject({
        objective: "Queued replacement",
        pendingPersistence: true,
      });
    });

    it("uses activity snapshots for non-active workspace sidebar fields", async () => {
      const workspaceId = "activity-fallback-workspace";
      const activityRecency = new Date("2024-01-03T12:00:00.000Z").getTime();
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: activityRecency,
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: "high",
        activeWorkflowRunIds: ["wfr_activity"],
        activeWorkflowRunCount: 1,
        todoStatus: { emoji: "🔄", message: "Run checks" },
        hasTodos: true,
      };

      // Recreate the store so the first activity.list call uses this test snapshot.
      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();

      // Let the initial activity.list call resolve and queue its state updates.
      await tick(0);

      createAndAddWorkspace(
        store,
        workspaceId,
        {
          createdAt: "2020-01-01T00:00:00.000Z",
        },
        false
      );

      const state = store.getWorkspaceState(workspaceId);
      expect(state.canInterrupt).toBe(true);
      expect(state.currentModel).toBe(activitySnapshot.lastModel);
      expect(state.currentThinkingLevel).toBe(activitySnapshot.lastThinkingLevel);
      expect(state.activeWorkflowRunIds).toEqual(["wfr_activity"]);
      expect(store.getWorkspaceSidebarState(workspaceId).activeWorkflowRunIds).toEqual([
        "wfr_activity",
      ]);
      expect(state.activeWorkflowRunCount).toBe(1);
      expect(store.getWorkspaceSidebarState(workspaceId).activeWorkflowRunCount).toBe(1);
      expect(state.agentStatus).toEqual(activitySnapshot.todoStatus ?? undefined);
      expect(state.recencyTimestamp).toBe(activitySnapshot.recency);
    });

    it("shows a waiting question of a chat that is not open, and drops it when answered", () => {
      const workspaceId = "background-question";
      createAndAddWorkspace(store, workspaceId, { createdAt: new Date(0).toISOString() }, false);
      const storeAccess = store as unknown as {
        applyWorkspaceActivitySnapshot: (
          workspaceId: string,
          snapshot: WorkspaceActivitySnapshot | null
        ) => void;
      };
      const snapshot: WorkspaceActivitySnapshot = {
        recency: 1,
        streaming: true,
        lastModel: null,
        lastThinkingLevel: null,
      };
      const isAwaiting = () => store.getWorkspaceSidebarState(workspaceId).awaitingUserQuestion;
      const listener = mock(() => undefined);
      const unsubscribe = store.subscribeKey(workspaceId, listener);

      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, snapshot);
      expect(isAwaiting()).toBe(false);
      listener.mockClear();
      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, {
        ...snapshot,
        awaitingUserQuestion: true,
      });
      expect(isAwaiting()).toBe(true);
      expect(listener).toHaveBeenCalled();
      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, snapshot);
      expect(isAwaiting()).toBe(false);
      unsubscribe();
    });

    it("publishes workflow run ID changes when the aggregate count stays constant", () => {
      const workspaceId = "workflow-id-change";
      createAndAddWorkspace(store, workspaceId, { createdAt: new Date(0).toISOString() }, false);
      const storeAccess = store as unknown as {
        applyWorkspaceActivitySnapshot: (
          workspaceId: string,
          snapshot: WorkspaceActivitySnapshot | null
        ) => void;
      };
      const baseSnapshot: WorkspaceActivitySnapshot = {
        recency: 1,
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        activeWorkflowRunCount: 1,
      };
      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, {
        ...baseSnapshot,
        activeWorkflowRunIds: ["wfr_alpha"],
      });

      let updateCount = 0;
      const unsubscribe = store.subscribeKey(workspaceId, () => {
        updateCount += 1;
      });
      try {
        storeAccess.applyWorkspaceActivitySnapshot(workspaceId, {
          ...baseSnapshot,
          activeWorkflowRunIds: ["wfr_beta"],
        });

        expect(updateCount).toBe(1);
        expect(store.getWorkspaceSidebarState(workspaceId).activeWorkflowRunIds).toEqual([
          "wfr_beta",
        ]);
      } finally {
        unsubscribe();
      }
    });

    it("publishes a bash-only exit wake count to the sidebar until activity clears it", () => {
      const workspaceId = "exit-wake-count";
      createAndAddWorkspace(store, workspaceId, { createdAt: new Date(0).toISOString() }, false);
      const storeAccess = store as unknown as {
        applyWorkspaceActivitySnapshot: (
          workspaceId: string,
          snapshot: WorkspaceActivitySnapshot | null
        ) => void;
      };
      const idle: WorkspaceActivitySnapshot = {
        recency: 1,
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
      };
      storeAccess.applyWorkspaceActivitySnapshot(workspaceId, idle);

      let updateCount = 0;
      const unsubscribe = store.subscribeKey(workspaceId, () => {
        updateCount += 1;
      });
      try {
        storeAccess.applyWorkspaceActivitySnapshot(workspaceId, {
          ...idle,
          activeBashExitWakeCount: 1,
        });
        expect(updateCount).toBe(1);
        expect(store.getWorkspaceSidebarState(workspaceId)).toMatchObject({
          activeBashExitWakeCount: 1,
          activeBashMonitorCount: 0,
        });

        storeAccess.applyWorkspaceActivitySnapshot(workspaceId, idle);
        expect(updateCount).toBe(2);
        expect(store.getWorkspaceSidebarState(workspaceId).activeBashExitWakeCount).toBe(0);
      } finally {
        unsubscribe();
      }
    });

    it("keeps activity snapshots authoritative for non-active stream state", async () => {
      const workspaceId = "activity-false-over-stale-aggregator";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T08:00:00.000Z").getTime(),
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
      };

      recreateStore();
      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const aggregator = store.getAggregator(workspaceId);
      expect(aggregator).toBeDefined();
      aggregator?.handleStreamStart({
        type: "stream-start",
        workspaceId,
        messageId: "stale-active-stream",
        model: "claude-sonnet-4",
        historySequence: 1,
        startTime: 1_000,
      });

      const state = store.getWorkspaceState(workspaceId);
      expect(state.canInterrupt).toBe(false);
    });

    it("falls back to persisted activity todoStatus for active workspaces when replayed todos are absent", async () => {
      const workspaceId = "active-activity-todo-fallback";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T09:00:00.000Z").getTime(),
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        todoStatus: { emoji: "🔄", message: "Persisted todo snapshot" },
        hasTodos: true,
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId);
      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.todoStatus ?? undefined);
    });

    it("derives active workspace status from the current todo list", () => {
      const workspaceId = "active-todo-status-workspace";
      createAndAddWorkspace(store, workspaceId);
      seedPinnedTodos(store, workspaceId, [
        { content: "Run typecheck", status: "in_progress" },
        { content: "Add regression test", status: "pending" },
      ]);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual({ emoji: "🔄", message: "Run typecheck" });
    });

    it("live todo derivation wins over aggregator getAgentStatus (status_set/heartbeat) for active workspaces", () => {
      // Codex round 6: aggregator.getAgentStatus() conflates status_set and
      // muxMeta.displayStatus into one field. A status_set value persisted
      // from a previous turn could mask a fresh todo_write in the current
      // turn. Live todo must win.
      const workspaceId = "active-live-todo-beats-aggregator-status";
      createAndAddWorkspace(store, workspaceId);
      seedPinnedTodos(store, workspaceId, [{ content: "Run typecheck", status: "in_progress" }]);

      // Simulate an aggregator that has a non-empty getAgentStatus()
      // (e.g. an old status_set from a previous turn). The new precedence
      // must ignore it because the live todo derivation is fresher.
      const aggregator = store.getAggregator(workspaceId);
      if (!aggregator) throw new Error("expected aggregator");
      spyOn(aggregator, "getAgentStatus").mockReturnValue({
        emoji: "🔍",
        message: "Investigating crash",
      });

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual({ emoji: "🔄", message: "Run typecheck" });
    });

    it("between turns a finished plan keeps its TODO chip but not the sidebar status", () => {
      const workspaceId = "active-finished-plan-status";
      createAndAddWorkspace(store, workspaceId);
      const todos: TodoItem[] = [
        { content: "Run typecheck", status: "completed" },
        { content: "Add regression test", status: "completed" },
      ];
      seedPinnedTodos(store, workspaceId, todos);
      const aggregator = store.getAggregator(workspaceId);
      if (!aggregator) throw new Error("expected aggregator");

      aggregator.handleStreamEnd({
        type: "stream-end",
        workspaceId,
        messageId: `${workspaceId}-stream`,
        metadata: { historySequence: 1, timestamp: 1_003, model: "claude-sonnet-4" },
        parts: [],
      });

      // The chip still reads 2/2, but the sidebar does not name the plan's last step: with the
      // plan cleared at the turn's end it fell through to the agent's own status, here none.
      const state = store.getWorkspaceState(workspaceId);
      expect(state.todos).toEqual(todos);
      expect(state.agentStatus).toBeUndefined();
    });

    it("falls back to persisted AI status for active workspaces with no live todos", async () => {
      // Live aggregator todos are the freshest signal for "what is the
      // agent doing right now" because `todo_write` is processed
      // synchronously, before the async setTodoStatus + activity-emit round
      // trip. So when the workspace has live todos we prefer those (see
      // the existing "derives active workspace status from the current todo
      // list" test). When there are NO live todos, the AI-generated
      // todoStatus from AgentStatusService still has to surface — that's
      // the common "free-form chat without a todo list" case.
      const workspaceId = "active-ai-no-live-todos";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T13:00:00.000Z").getTime(),
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        todoStatus: { emoji: "🛠️", message: "AI-generated summary" },
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId);
      // Intentionally no seedPinnedTodos — the aggregator has no todos, so
      // the live derivation returns undefined and the persisted AI status
      // must surface through the fallback chain.

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.todoStatus ?? undefined);
    });

    it("prefers todo-derived activity status for inactive workspaces", async () => {
      const workspaceId = "activity-fallback-todo-status-workspace";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T12:00:00.000Z").getTime(),
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: "high",
        todoStatus: { emoji: "🔄", message: "Run typecheck" },
        hasTodos: true,
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.todoStatus ?? undefined);
    });

    it("prefers transient displayStatus over todo-derived status for inactive workspaces", async () => {
      const workspaceId = "activity-fallback-display-status-workspace";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T15:00:00.000Z").getTime(),
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        displayStatus: { emoji: "🤔", message: "Deciding execution strategy" },
        todoStatus: { emoji: "🔄", message: "Run typecheck" },
        hasTodos: true,
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.displayStatus ?? undefined);
    });

    it("uses todoStatus from the activity snapshot for inactive workspaces", async () => {
      // todoStatus is the persistent sidebar slot — written by both the
      // small-model AgentStatusService and the todo-derivation path. Inactive
      // workspaces don't run the aggregator, so the snapshot's todoStatus is
      // what the sidebar must show.
      const workspaceId = "activity-fallback-todo-status-workspace";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T16:00:00.000Z").getTime(),
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        todoStatus: { emoji: "🛠️", message: "Wiring sidebar precedence" },
        hasTodos: true,
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.todoStatus ?? undefined);
    });

    it("keeps displayStatus precedence over todoStatus so explicit system status still wins", async () => {
      // displayStatus is a deliberate, system-driven signal (e.g. "Compacting
      // idle workspace…"). It must outrank todoStatus — otherwise a periodic
      // small-model rewrite of todoStatus would mask the explicit progress
      // message the backend is trying to communicate.
      const workspaceId = "activity-fallback-display-over-todo";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T17:00:00.000Z").getTime(),
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        displayStatus: { emoji: "💤", message: "Compacting idle workspace" },
        todoStatus: { emoji: "🛠️", message: "Wiring sidebar precedence" },
        hasTodos: false,
      };

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toEqual(activitySnapshot.displayStatus ?? undefined);
    });

    it("suppresses stale legacy status fallback when activity says the todo list is empty", async () => {
      const workspaceId = "activity-fallback-empty-todo-status";
      const activitySnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-04T18:00:00.000Z").getTime(),
        streaming: false,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: null,
        hasTodos: false,
      };

      localStorageBacking.set(
        getStatusStateKey(workspaceId),
        JSON.stringify({ emoji: "🔍", message: "Old persisted status" })
      );

      mockActivityList.mockResolvedValue({ [workspaceId]: activitySnapshot });
      recreateStore();
      await tick(0);

      createAndAddWorkspace(store, workspaceId, { createdAt: "2020-01-01T00:00:00.000Z" }, false);

      const state = store.getWorkspaceState(workspaceId);
      expect(state.agentStatus).toBeUndefined();
    });

    it("fires response-complete callback when a background workspace stops streaming", async () => {
      const activeWorkspaceId = "active-workspace";
      const backgroundWorkspaceId = "background-workspace";
      const initialRecency = new Date("2024-01-05T00:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency + 1, streaming: false }]
      );
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, activeWorkspaceId);
      createAndAddWorkspace(store, backgroundWorkspaceId, {}, false);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completedAt: initialRecency + 1,
      });
    });

    it("does not fire activity-driven completion for the pinned side chat", async () => {
      const activeWorkspaceId = "active-workspace-pinned-stop";
      const pinnedWorkspaceId = "pinned-workspace-stop";
      const initialRecency = new Date("2024-01-05T00:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseCompletion = mockBackgroundActivityTransition(
        pinnedWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency + 1, streaming: false }]
      );
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, activeWorkspaceId);
      createAndAddWorkspace(store, pinnedWorkspaceId, {}, false);
      store.acquirePinnedWorkspace(pinnedWorkspaceId);
      releaseCompletion();
      await tick(0);

      // The side chat is on screen with a live onChat loop; its stream-end is authoritative.
      expect(onResponseComplete).not.toHaveBeenCalled();
    });

    it("marks background compaction stops from activity snapshots as non-notifying completions", async () => {
      const activeWorkspaceId = "active-workspace-compaction-snapshot";
      const backgroundWorkspaceId = "background-workspace-compaction-snapshot";
      const initialRecency = new Date("2024-01-05T12:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [
          {
            ...initialSnapshot,
            recency: initialRecency + 1,
            streaming: false,
            isCompaction: true,
          },
        ]
      );
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, activeWorkspaceId);
      createAndAddWorkspace(store, backgroundWorkspaceId, {}, false);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completion: { kind: "compaction" },
        completedAt: initialRecency + 1,
      });
    });

    it("preserves internal resume metadata across background handoffs", async () => {
      const activeWorkspaceId = "active-workspace-internal-resume-background";
      const backgroundWorkspaceId = "background-workspace-internal-resume-background";
      const initialRecency = new Date("2024-01-06T00:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency, { streamingGeneration: 1 });
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [
          { ...initialSnapshot, streamingGeneration: 2 },
          {
            ...initialSnapshot,
            recency: initialRecency + 1,
            streaming: false,
            streamingGeneration: 2,
          },
        ]
      );
      mockChatStreamFor(backgroundWorkspaceId, function* () {
        yield compactionRequestEvent(
          "internal-resume-compaction-request",
          compactionFollowUp({ text: "Continue", dispatchOptions: { source: "internal-resume" } })
        );
        yield streamStartEvent(backgroundWorkspaceId, "compaction-stream", {
          historySequence: 2,
          mode: "exec",
        });
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, backgroundWorkspaceId);
      expect(
        await waitUntil(() => store.getWorkspaceState(backgroundWorkspaceId).isCompacting)
      ).toBe(true);
      createAndAddWorkspace(store, activeWorkspaceId);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completion: { kind: "compaction", suppressNotification: true },
        completedAt: initialRecency + 1,
      });
    });

    it("preserves queued auto-follow-up metadata for background completion callbacks", async () => {
      const activeWorkspaceId = "active-workspace-queued-follow-up-background";
      const backgroundWorkspaceId = "background-workspace-queued-follow-up-background";
      const initialRecency = new Date("2024-01-07T00:00:00.000Z").getTime();
      const followUpText = "follow-up after response";
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency + 1, streaming: false }]
      );
      mockChatStreamFor(backgroundWorkspaceId, function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
        yield streamStartEvent(backgroundWorkspaceId, "response-stream");
        yield queuedFollowUpEvent(backgroundWorkspaceId, followUpText);
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, backgroundWorkspaceId);
      expect(
        await waitUntil(() => {
          const state = store.getWorkspaceState(backgroundWorkspaceId);
          return state.canInterrupt && state.queuedMessage?.content === followUpText;
        })
      ).toBe(true);
      createAndAddWorkspace(store, activeWorkspaceId);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completion: { kind: "response", hasAutoFollowUp: true },
        completedAt: initialRecency + 1,
      });
    });

    it("does not let stale queued auto-follow-up state suppress the final background completion", async () => {
      const activeWorkspaceId = "active-workspace-after-handoff";
      const backgroundWorkspaceId = "background-workspace-after-handoff";
      const initialRecency = new Date("2024-01-07T12:00:00.000Z").getTime();
      const followUpText = "follow-up after response";
      const initialSnapshot = createActivitySnapshot(initialRecency, { streamingGeneration: 1 });
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [
          { ...initialSnapshot, streamingGeneration: 2 },
          {
            ...initialSnapshot,
            recency: initialRecency + 1,
            streaming: false,
            streamingGeneration: 2,
          },
        ]
      );
      mockChatStreamFor(backgroundWorkspaceId, function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
        yield streamStartEvent(backgroundWorkspaceId, "response-stream-a");
        yield queuedFollowUpEvent(backgroundWorkspaceId, followUpText);
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, backgroundWorkspaceId);
      expect(
        await waitUntil(() => {
          const state = store.getWorkspaceState(backgroundWorkspaceId);
          return state.canInterrupt && state.queuedMessage?.content === followUpText;
        })
      ).toBe(true);
      createAndAddWorkspace(store, activeWorkspaceId);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completedAt: initialRecency + 1,
      });
    });

    it("preserves compaction auto-follow-up metadata for background completion callbacks", async () => {
      const activeWorkspaceId = "active-workspace-continue";
      const backgroundWorkspaceId = "background-workspace-continue";
      const initialRecency = new Date("2024-01-08T00:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency + 1, streaming: false }]
      );
      mockChatStreamFor(backgroundWorkspaceId, function* () {
        yield compactionRequestEvent("compaction-request-msg", compactionFollowUp());
        yield streamStartEvent(backgroundWorkspaceId, "compaction-stream", {
          historySequence: 2,
          mode: "exec",
        });
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, backgroundWorkspaceId);
      expect(
        await waitUntil(() => store.getWorkspaceState(backgroundWorkspaceId).isCompacting)
      ).toBe(true);
      createAndAddWorkspace(store, activeWorkspaceId);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completion: { kind: "compaction" },
        completedAt: initialRecency + 1,
      });
    });

    it("marks normal completions with queued follow-up for active callbacks", async () => {
      const workspaceId = "active-workspace-normal-queued-follow-up";
      const followUpText = "follow-up after response";
      mockChatStreamFor(workspaceId, function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
        yield streamStartEvent(workspaceId, "response-stream");
        yield queuedFollowUpEvent(workspaceId, followUpText);
        yield {
          type: "stream-end",
          workspaceId,
          messageId: "response-stream",
          metadata: { model: TEST_MODEL },
          parts: [],
        };
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => onResponseComplete.mock.calls.length > 0)).toBe(true);

      expectResponseComplete(onResponseComplete, {
        workspaceId,
        messageId: "response-stream",
        isFinal: true,
        finalText: "",
        completion: { kind: "response", hasAutoFollowUp: true },
        completedAt: expect.any(Number),
      });
    });

    it("marks compaction completions with queued follow-up as auto-follow-up for active callbacks", async () => {
      const workspaceId = "active-workspace-queued-follow-up";
      const timestamp = Date.now();
      mockChatStreamFor(workspaceId, function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
        yield compactionRequestEvent("compaction-request-msg", undefined, timestamp);
        yield streamStartEvent(workspaceId, "compaction-stream", {
          historySequence: 2,
          startTime: timestamp + 1,
          mode: "compact",
        });
        yield queuedFollowUpEvent(workspaceId, "follow-up after compaction");
        yield {
          type: "stream-end",
          workspaceId,
          messageId: "compaction-stream",
          metadata: { model: TEST_MODEL },
          parts: [],
        };
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => onResponseComplete.mock.calls.length > 0)).toBe(true);

      expectResponseComplete(onResponseComplete, {
        workspaceId,
        messageId: "compaction-stream",
        isFinal: true,
        finalText: "",
        completion: { kind: "compaction" },
        completedAt: expect.any(Number),
      });
    });

    // Regression for #4482: compaction that interrupts a running stream (stream-abort), runs the
    // compaction turn, then continues must not notify for the interrupted stream or the
    // compaction boundary. A user-authored follow-up then notifies exactly once; the generated
    // "Continue" of a mid-stream auto-compaction (source "internal-resume", synthetic row) is an
    // implementation detail and stays silent by design (#3261).
    it.each([
      {
        name: "user-authored follow-up",
        followUp: compactionFollowUp(),
        syntheticContinue: false,
        expectedContinueCompletion: undefined,
        expectedNotified: ["continue-stream"] as string[],
      },
      {
        name: "mid-stream internal resume",
        followUp: compactionFollowUp({
          text: "Continue",
          dispatchOptions: { source: "internal-resume" },
        }),
        syntheticContinue: true,
        expectedContinueCompletion: {
          kind: "response",
          hasAutoFollowUp: false,
          suppressNotification: true,
        },
        expectedNotified: [] as string[],
      },
    ])(
      "interrupt + compaction + continue ($name) never double-notifies",
      async ({ followUp, syntheticContinue, expectedContinueCompletion, expectedNotified }) => {
        const workspaceId = `active-workspace-force-compaction-${syntheticContinue ? "resume" : "user"}`;
        const timestamp = Date.now();
        mockChatStreamFor(workspaceId, function* () {
          yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
          yield streamStartEvent(workspaceId, "interrupted-stream", {
            startTime: timestamp,
            agentId: "exec",
          });
          yield {
            type: "stream-delta",
            workspaceId,
            messageId: "interrupted-stream",
            delta: "partial answer",
            tokens: 2,
            timestamp: timestamp + 1,
          };
          yield compactionRequestEvent("force-compaction-request", followUp, timestamp, 2);
          yield {
            type: "stream-abort",
            workspaceId,
            messageId: "interrupted-stream",
            abortReason: "system",
            metadata: {},
          };
          yield streamStartEvent(workspaceId, "compaction-stream", {
            historySequence: 3,
            startTime: timestamp + 2,
            mode: "compact",
            agentId: "compact",
          });
          yield queuedFollowUpEvent(workspaceId, followUp.text);
          yield {
            type: "stream-end",
            workspaceId,
            messageId: "compaction-stream",
            metadata: { model: TEST_MODEL },
            parts: [],
          };
          // Compaction replaces history with its summary (carrying the pending follow-up), then
          // the backend dispatches the follow-up as a user row and drains the queue.
          yield {
            type: "message",
            id: "compaction-summary",
            role: "assistant",
            parts: [{ type: "text", text: "Compacted summary" }],
            metadata: {
              historySequence: 4,
              timestamp: timestamp + 3,
              compacted: "user",
              compactionBoundary: true,
              compactionEpoch: 1,
              muxMetadata: { type: "compaction-summary", pendingFollowUp: followUp },
            },
          };
          yield {
            type: "message",
            id: "continue-request",
            role: "user",
            parts: [{ type: "text", text: followUp.text }],
            metadata: {
              historySequence: 5,
              timestamp: timestamp + 4,
              ...(syntheticContinue ? { synthetic: true, uiVisible: true } : {}),
            },
          };
          yield {
            type: "queued-message-changed",
            workspaceId,
            queuedMessages: [],
            displayText: "",
          };
          yield streamStartEvent(workspaceId, "continue-stream", {
            historySequence: 6,
            startTime: timestamp + 5,
            agentId: "exec",
          });
          yield {
            type: "stream-delta",
            workspaceId,
            messageId: "continue-stream",
            delta: "continued answer",
            tokens: 2,
            timestamp: timestamp + 6,
          };
          yield {
            type: "stream-end",
            workspaceId,
            messageId: "continue-stream",
            metadata: { model: TEST_MODEL },
            parts: [],
          };
        });
        const onResponseComplete = createResponseCompleteSpy();

        recreateStore(onResponseComplete);
        createAndAddWorkspace(store, workspaceId);
        expect(
          await waitUntil(() =>
            onResponseComplete.mock.calls.some(([event]) => event.messageId === "continue-stream")
          )
        ).toBe(true);
        // Let any trailing duplicate surface before counting.
        await tick(10);

        const events = onResponseComplete.mock.calls.map(([event]) => event);
        expect(events.some((event) => event.messageId === "interrupted-stream")).toBe(false);
        const continueEvents = events.filter((event) => event.messageId === "continue-stream");
        expect(continueEvents).toHaveLength(1);
        expect(continueEvents[0]?.completion).toEqual(expectedContinueCompletion);
        // Same predicate App.tsx uses to decide whether to show the notification.
        const notified = events.filter((event) => shouldNotifyOnResponseComplete(event.completion));
        expect(notified.map((event) => event.messageId)).toEqual(expectedNotified);
      }
    );

    it("preserves queued auto-follow-up metadata for background compaction completions", async () => {
      const activeWorkspaceId = "active-workspace-background-queued-follow-up";
      const backgroundWorkspaceId = "background-workspace-background-queued-follow-up";
      const initialRecency = new Date("2024-01-09T00:00:00.000Z").getTime();
      const followUpText = "follow-up after compaction";
      const timestamp = Date.now();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundCompletion = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency + 1, streaming: false }]
      );
      mockChatStreamFor(backgroundWorkspaceId, function* () {
        yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
        yield compactionRequestEvent("compaction-request-msg", undefined, timestamp);
        yield streamStartEvent(backgroundWorkspaceId, "compaction-stream", {
          historySequence: 2,
          startTime: timestamp + 1,
          mode: "compact",
        });
        yield queuedFollowUpEvent(backgroundWorkspaceId, followUpText);
      });
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, backgroundWorkspaceId);
      expect(
        await waitUntil(() => {
          const state = store.getWorkspaceState(backgroundWorkspaceId);
          return state.isCompacting && state.queuedMessage?.content === followUpText;
        })
      ).toBe(true);
      createAndAddWorkspace(store, activeWorkspaceId);
      releaseBackgroundCompletion();
      await tick(0);

      expectResponseComplete(onResponseComplete, {
        workspaceId: backgroundWorkspaceId,
        isFinal: true,
        completion: { kind: "compaction" },
        completedAt: initialRecency + 1,
      });
    });

    it("does not fire response-complete callback when background streaming stops without recency advance", async () => {
      const activeWorkspaceId = "active-workspace-no-replay";
      const backgroundWorkspaceId = "background-workspace-no-replay";
      const initialRecency = new Date("2024-01-06T00:00:00.000Z").getTime();
      const initialSnapshot = createActivitySnapshot(initialRecency);
      const releaseBackgroundTransition = mockBackgroundActivityTransition(
        backgroundWorkspaceId,
        initialSnapshot,
        [{ ...initialSnapshot, recency: initialRecency, streaming: false }]
      );
      const onResponseComplete = createResponseCompleteSpy();

      recreateStore(onResponseComplete);
      createAndAddWorkspace(store, activeWorkspaceId);
      createAndAddWorkspace(store, backgroundWorkspaceId, {}, false);
      releaseBackgroundTransition();
      await tick(0);

      expect(onResponseComplete).not.toHaveBeenCalled();
    });
    it("clears activity stream-start recency cache on dispose", () => {
      const workspaceId = "dispose-clears-activity-recency";
      // Private on purpose: a disposed store exposes no reads, so the leak check needs the map.
      const internalStore = getInternal<{
        activityStreamingStartRecency: Map<string, number>;
      }>(store);

      internalStore.activityStreamingStartRecency.set(workspaceId, Date.now());
      expect(internalStore.activityStreamingStartRecency.has(workspaceId)).toBe(true);

      store.dispose();

      expect(internalStore.activityStreamingStartRecency.size).toBe(0);
    });

    it("keeps newer subscription deltas over a stale bootstrap-retry list", async () => {
      const workspaceId = "activity-retry-delta-race";
      resetStore();

      let listCallCount = 0;
      let releaseSecondList!: (value: Record<string, WorkspaceActivitySnapshot> | null) => void;
      const secondList = new Promise<Record<string, WorkspaceActivitySnapshot> | null>(
        (resolve) => {
          releaseSecondList = resolve;
        }
      );
      mockActivityList.mockImplementation(
        (): Promise<Record<string, WorkspaceActivitySnapshot> | null> => {
          listCallCount += 1;
          return listCallCount === 1 ? Promise.resolve(null) : secondList;
        }
      );

      let releaseEvent!: () => void;
      const eventGate = new Promise<void>((resolve) => {
        releaseEvent = resolve;
      });
      const deltaSnapshot: WorkspaceActivitySnapshot = {
        recency: new Date("2024-01-08T00:00:00.000Z").getTime(),
        streaming: true,
        lastModel: "claude-sonnet-4",
        lastThinkingLevel: "high",
      };
      mockActivitySubscribe.mockImplementation(async function* (
        _input?: void,
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceActivityEvent, void, unknown> {
        await eventGate;
        yield { type: "activity", workspaceId, activity: deltaSnapshot };
        await waitForAbortSignal(options?.signal);
      });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient({ workspace: mockClient.workspace, terminal: mockClient.terminal } as any);
      createAndAddWorkspace(
        store,
        workspaceId,
        {
          createdAt: "2020-01-01T00:00:00.000Z",
        },
        false
      );

      // The bootstrap retry's list() is in flight (blocked)...
      const secondListStarted = await waitUntil(() => listCallCount >= 2, 5000);
      expect(secondListStarted).toBe(true);
      // ...a live delta lands for this workspace while it is pending...
      releaseEvent();
      const deltaApplied = await waitUntil(
        () => store.getWorkspaceState(workspaceId).canInterrupt === true
      );
      expect(deltaApplied).toBe(true);

      // ...then the older list arrives WITHOUT that workspace: it must confer
      // authority but must not clear the newer delta.
      releaseSecondList({});
      const authoritative = await waitUntil(() => store.isActivityAuthoritative());
      expect(authoritative).toBe(true);
      expect(store.getWorkspaceState(workspaceId).canInterrupt).toBe(true);
    });
  });

  describe("activity goal updates", () => {
    const goal: GoalSnapshot = {
      goalId: "00000000-0000-4000-8000-000000000001",
      status: "active",
      objective: "Ship it",
      budgetCents: 500,
      costCents: 10,
      turnsUsed: 1,
      turnCap: 5,
      startedAtMs: 1,
    };

    it("re-renders the workspace when a compared goal field changes", async () => {
      const workspaceId = "activity-goal-cost";
      const listener = mock(() => undefined);
      const releaseActivity = mockBackgroundActivityTransition(
        workspaceId,
        createActivitySnapshot(1, { streaming: false, goal }),
        [
          // Only startedAtMs changes: no re-render.
          createActivitySnapshot(1, { streaming: false, goal: { ...goal, startedAtMs: 2 } }),
          createActivitySnapshot(1, { streaming: false, goal: { ...goal, costCents: 11 } }),
        ]
      );
      recreateStore();
      createAndAddWorkspace(store, workspaceId, {}, false);
      expect(await waitUntil(() => store.getWorkspaceState(workspaceId).goal != null)).toBe(true);
      store.subscribeKey(workspaceId, listener);

      releaseActivity();

      expect(
        await waitUntil(() => store.getWorkspaceState(workspaceId).goal?.costCents === 11)
      ).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe("terminal activity", () => {
    it("propagates terminal activity to sidebar state", async () => {
      const workspaceId = "terminal-activity-workspace";
      const events: TerminalActivityEvent[] = [
        {
          type: "snapshot",
          workspaces: {
            [workspaceId]: { activeCount: 2, totalSessions: 3 },
          },
        },
      ];

      const terminalSubscribeMock = mock(async function* (
        _input?: void,
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<TerminalActivityEvent, void, unknown> {
        for (const event of events) {
          yield event;
        }
        await waitForAbortSignal(options?.signal);
      });

      const testClient = {
        ...mockClient,
        terminal: {
          activity: {
            subscribe: terminalSubscribeMock,
          },
        },
      };

      resetStore();
      store.syncWorkspaces(
        new Map([
          [
            workspaceId,
            makeWorkspaceMetadata(workspaceId, {
              name: "test-branch",
              projectPath: "/test",
              namedWorkspacePath: "/test/test-branch",
              createdAt: "2024-01-01T00:00:00.000Z",
            }),
          ],
        ])
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient(testClient as any);

      await tick(50);

      const sidebarState = store.getWorkspaceSidebarState(workspaceId);
      expect(sidebarState.terminalActiveCount).toBe(2);
      expect(sidebarState.terminalSessionCount).toBe(3);
    });

    it("treats missing terminal.activity.subscribe as unsupported capability (no crash/retry)", async () => {
      const workspaceId = "partial-client-workspace";

      resetStore();

      store.syncWorkspaces(
        new Map([
          [
            workspaceId,
            makeWorkspaceMetadata(workspaceId, {
              name: "partial-branch",
              projectPath: "/test",
              namedWorkspacePath: "/test/partial-branch",
              createdAt: "2024-01-01T00:00:00.000Z",
            }),
          ],
        ])
      );

      // Client with terminal namespace but no activity.subscribe — should not throw.
      const partialClient = {
        workspace: mockClient.workspace,
        terminal: {},
      };

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient(partialClient as any);

      await tick(50);

      const sidebarState = store.getWorkspaceSidebarState(workspaceId);
      expect(sidebarState.terminalActiveCount).toBe(0);
      expect(sidebarState.terminalSessionCount).toBe(0);
    });

    it("re-arms terminal activity after unsupported client is replaced with supported client", async () => {
      const workspaceId = "rearm-terminal-workspace";

      resetStore();
      store.syncWorkspaces(
        new Map([
          [
            workspaceId,
            makeWorkspaceMetadata(workspaceId, {
              name: "rearm-branch",
              projectPath: "/test",
              namedWorkspacePath: "/test/rearm-branch",
              createdAt: "2024-01-01T00:00:00.000Z",
            }),
          ],
        ])
      );

      // First: set an unsupported client (no terminal.activity.subscribe)
      const partialClient = {
        workspace: mockClient.workspace,
        terminal: {},
      };
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient(partialClient as any);
      await tick(50);

      // Confirm terminal counts are zero after unsupported client.
      expect(store.getWorkspaceSidebarState(workspaceId).terminalActiveCount).toBe(0);
      expect(store.getWorkspaceSidebarState(workspaceId).terminalSessionCount).toBe(0);

      // Second: replace with a supported client that has terminal.activity.subscribe.
      const terminalSubscribeMock = mock(async function* (
        _input?: void,
        options?: { signal?: AbortSignal }
      ): AsyncGenerator<TerminalActivityEvent, void, unknown> {
        yield {
          type: "snapshot",
          workspaces: {
            [workspaceId]: { activeCount: 1, totalSessions: 2 },
          },
        };
        await waitForAbortSignal(options?.signal);
      });

      const fullClient = {
        ...mockClient,
        terminal: {
          activity: {
            subscribe: terminalSubscribeMock,
          },
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      store.setClient(fullClient as any);
      await tick(50);

      // The subscription should start after the supported client is set.
      expect(terminalSubscribeMock).toHaveBeenCalled();
      const sidebarState = store.getWorkspaceSidebarState(workspaceId);
      expect(sidebarState.terminalActiveCount).toBe(1);
      expect(sidebarState.terminalSessionCount).toBe(2);
    });

    it("defaults terminal counts to zero when no activity", () => {
      const workspaceId = "no-terminal-workspace";

      resetStore();

      store.syncWorkspaces(
        new Map([
          [
            workspaceId,
            makeWorkspaceMetadata(workspaceId, {
              name: "empty-branch",
              projectPath: "/test",
              namedWorkspacePath: "/test/empty-branch",
              createdAt: "2024-01-01T00:00:00.000Z",
            }),
          ],
        ])
      );

      const sidebarState = store.getWorkspaceSidebarState(workspaceId);
      expect(sidebarState.terminalActiveCount).toBe(0);
      expect(sidebarState.terminalSessionCount).toBe(0);
    });
  });

  // The timeline panel reads one refcounted backend subscription per workspace: its snapshot is
  // the newest page, live batches merge into it, and older pages load from the snapshot cursor.
  describe("workspace timeline", () => {
    const timelineEvent = (seq: number): TimelineEvent => ({
      v: 1,
      seq,
      id: `event-${seq}`,
      ts: seq,
      kind: "turn.completed",
      source: { system: "workspace" },
    });

    // Inputs come from the store's client contract, payloads from the shared timeline schema,
    // so a change on either side of the IPC boundary breaks these tests at compile time.
    type TimelineClient = NonNullable<
      Parameters<WorkspaceStore["setClient"]>[0]
    >["workspace"]["timeline"];
    let feed: ControllableAsyncIterable<TimelineSubscriptionEvent>;
    let subscribeSignals: AbortSignal[];
    const mockTimelineSubscribe = mock(
      (_input: Parameters<TimelineClient["subscribe"]>[0], options?: { signal?: AbortSignal }) => {
        if (options?.signal) subscribeSignals.push(options.signal);
        return Promise.resolve(feed.iterable);
      }
    );
    const mockTimelineList = mock(
      (_input: Parameters<TimelineClient["list"]>[0]): Promise<TimelinePage> =>
        Promise.resolve({ events: [], nextCursor: null, hasOlder: false })
    );

    beforeEach(() => {
      feed = createControllableAsyncIterable<TimelineSubscriptionEvent>();
      subscribeSignals = [];
      mockTimelineSubscribe.mockClear();
      mockTimelineList.mockClear();
      resetStore();
      store.setClient({
        ...mockClient,
        workspace: {
          ...mockClient.workspace,
          timeline: { subscribe: mockTimelineSubscribe, list: mockTimelineList },
        },
      } as unknown as Parameters<WorkspaceStore["setClient"]>[0]);
    });

    const seqs = (workspaceId: string) =>
      store.getWorkspaceTimeline(workspaceId).events.map((event) => event.seq);

    /** Register and subscribe a workspace whose snapshot is events 3 and 2, with older events. */
    const openTimeline = async (workspaceId: string) => {
      createAndAddWorkspace(store, workspaceId, {}, false);
      const unsubscribe = store.subscribeTimeline(workspaceId, () => undefined);
      feed.push({
        type: "snapshot",
        events: [timelineEvent(3), timelineEvent(2)],
        nextCursor: 2,
        hasOlder: true,
      });
      expect(await waitUntil(() => store.getWorkspaceTimeline(workspaceId).initialized)).toBe(true);
      return unsubscribe;
    };

    it("shares one backend subscription between listeners and shows its snapshot", async () => {
      const workspaceId = "timeline-shared";
      const listener = mock(() => undefined);
      createAndAddWorkspace(store, workspaceId, {}, false);
      store.subscribeTimeline(workspaceId, listener);
      store.subscribeTimeline(workspaceId, () => undefined);
      expect(mockTimelineSubscribe).toHaveBeenCalledTimes(1);
      expect(mockTimelineSubscribe.mock.calls[0][0]).toEqual({ workspaceId });

      feed.push({ type: "snapshot", events: [timelineEvent(3)], nextCursor: 3, hasOlder: true });

      expect(await waitUntil(() => listener.mock.calls.length > 0)).toBe(true);
      expect(store.getWorkspaceTimeline(workspaceId)).toEqual({
        events: [timelineEvent(3)],
        nextCursor: 3,
        hasOlder: true,
        initialized: true,
        loadingOlder: false,
        loadError: null,
        loadErrorKind: null,
      });
    });

    it("marks an empty snapshot as initialized so the panel shows its empty state", async () => {
      const workspaceId = "timeline-empty";
      createAndAddWorkspace(store, workspaceId, {}, false);
      store.subscribeTimeline(workspaceId, () => undefined);
      feed.push({ type: "snapshot", events: [], nextCursor: null, hasOlder: false });

      expect(await waitUntil(() => store.getWorkspaceTimeline(workspaceId).initialized)).toBe(true);
      expect(store.getWorkspaceTimeline(workspaceId).events).toEqual([]);
    });

    it("merges appended live events and skips empty batches", async () => {
      const workspaceId = "timeline-appended";
      const listener = mock(() => undefined);
      await openTimeline(workspaceId);
      store.subscribeTimeline(workspaceId, listener);

      feed.push({ type: "appended", events: [] });
      feed.push({ type: "appended", events: [timelineEvent(4)] });

      expect(await waitUntil(() => seqs(workspaceId).length === 3)).toBe(true);
      expect(seqs(workspaceId)).toEqual([4, 3, 2]);
      // Only the non-empty batch notified listeners.
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getWorkspaceTimeline(workspaceId)).toMatchObject({
        nextCursor: 2,
        hasOlder: true,
      });
    });

    it("closes the backend subscription and drops the timeline after the last listener", async () => {
      const workspaceId = "timeline-refcount";
      const unsubscribeFirst = await openTimeline(workspaceId);
      const unsubscribeSecond = store.subscribeTimeline(workspaceId, () => undefined);

      unsubscribeFirst();
      expect(subscribeSignals[0].aborted).toBe(false);
      expect(seqs(workspaceId)).toEqual([3, 2]);

      unsubscribeSecond();
      expect(subscribeSignals[0].aborted).toBe(true);
      expect(store.getWorkspaceTimeline(workspaceId).initialized).toBe(false);
      expect(seqs(workspaceId)).toEqual([]);

      // A later listener opens a fresh subscription.
      store.subscribeTimeline(workspaceId, () => undefined);
      expect(mockTimelineSubscribe).toHaveBeenCalledTimes(2);
    });

    it("subscribes a listener that came before the workspace was registered", () => {
      const workspaceId = "timeline-early-listener";
      store.subscribeTimeline(workspaceId, () => undefined);
      expect(mockTimelineSubscribe).not.toHaveBeenCalled();

      createAndAddWorkspace(store, workspaceId, {}, false);
      expect(mockTimelineSubscribe).toHaveBeenCalledTimes(1);
    });

    it("closes a subscription that opens after its listener left", async () => {
      const workspaceId = "timeline-late-open";
      const onReturn = mock(() => undefined);
      feed = createControllableAsyncIterable<TimelineSubscriptionEvent>({ onReturn });
      let openSubscription!: () => void;
      mockTimelineSubscribe.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            openSubscription = () => resolve(feed.iterable);
          })
      );
      createAndAddWorkspace(store, workspaceId, {}, false);
      const unsubscribe = store.subscribeTimeline(workspaceId, () => undefined);

      unsubscribe();
      openSubscription();

      expect(await waitUntil(() => onReturn.mock.calls.length > 0)).toBe(true);
      expect(store.getWorkspaceTimeline(workspaceId).initialized).toBe(false);
    });

    it("shows a failed subscription as an error until the user retries", async () => {
      const workspaceId = "timeline-subscription-error";
      mockTimelineSubscribe.mockImplementationOnce(() => Promise.reject(new Error("backend gone")));
      createAndAddWorkspace(store, workspaceId, {}, false);
      store.subscribeTimeline(workspaceId, () => undefined);

      expect(
        await waitUntil(() => store.getWorkspaceTimeline(workspaceId).loadError !== null)
      ).toBe(true);
      expect(store.getWorkspaceTimeline(workspaceId)).toMatchObject({
        initialized: true,
        loadError: "backend gone",
        loadErrorKind: "subscription",
      });

      store.retryTimeline(workspaceId);
      expect(mockTimelineSubscribe).toHaveBeenCalledTimes(2);
      expect(store.getWorkspaceTimeline(workspaceId)).toMatchObject({
        initialized: false,
        loadError: null,
      });
      feed.push({
        type: "snapshot",
        events: [timelineEvent(1)],
        nextCursor: null,
        hasOlder: false,
      });
      expect(await waitUntil(() => seqs(workspaceId).length === 1)).toBe(true);
    });

    it("loads the next older page from the snapshot cursor", async () => {
      const workspaceId = "timeline-older-page";
      await openTimeline(workspaceId);
      let resolvePage!: (page: TimelinePage) => void;
      mockTimelineList.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          })
      );

      const loading = store.loadOlderTimeline(workspaceId);
      expect(mockTimelineList).toHaveBeenCalledWith({ workspaceId, cursor: 2 });
      expect(store.getWorkspaceTimeline(workspaceId).loadingOlder).toBe(true);
      // A second request while the page loads does not fetch it twice.
      await store.loadOlderTimeline(workspaceId);
      expect(mockTimelineList).toHaveBeenCalledTimes(1);

      resolvePage({ events: [timelineEvent(1)], nextCursor: null, hasOlder: false });
      await loading;

      expect(seqs(workspaceId)).toEqual([3, 2, 1]);
      expect(store.getWorkspaceTimeline(workspaceId)).toMatchObject({
        nextCursor: null,
        hasOlder: false,
        loadingOlder: false,
      });
      // Without older events there is nothing left to load.
      await store.loadOlderTimeline(workspaceId);
      expect(mockTimelineList).toHaveBeenCalledTimes(1);
    });

    it("keeps the loaded events and shows a pagination error when a page fails", async () => {
      const workspaceId = "timeline-older-page-error";
      await openTimeline(workspaceId);
      mockTimelineList.mockImplementationOnce(() => Promise.reject(new Error("page failed")));

      await store.loadOlderTimeline(workspaceId);

      expect(seqs(workspaceId)).toEqual([3, 2]);
      expect(store.getWorkspaceTimeline(workspaceId)).toMatchObject({
        nextCursor: 2,
        hasOlder: true,
        loadingOlder: false,
        loadError: "page failed",
        loadErrorKind: "pagination",
      });
    });

    it("drops an older page that resolves after the timeline was reset", async () => {
      const workspaceId = "timeline-older-page-stale";
      await openTimeline(workspaceId);
      let resolvePage!: (page: TimelinePage) => void;
      mockTimelineList.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          })
      );

      const loading = store.loadOlderTimeline(workspaceId);
      store.retryTimeline(workspaceId);
      resolvePage({ events: [timelineEvent(1)], nextCursor: null, hasOlder: false });
      await loading;

      expect(seqs(workspaceId)).toEqual([]);
      expect(store.getWorkspaceTimeline(workspaceId).loadingOlder).toBe(false);
    });
  });

  describe("getWorkspaceRecency", () => {
    it("should return stable reference when values unchanged", () => {
      const recency1 = store.getWorkspaceRecency();
      const recency2 = store.getWorkspaceRecency();

      // Should be same reference (cached)
      expect(recency1).toBe(recency2);
    });
  });

  // Timing stats stream from one refcounted backend subscription per workspace, opened only
  // while the UI shows them.
  describe("workspace timing stats", () => {
    const snapshot = (generatedAt: number): WorkspaceStatsSnapshot => ({
      workspaceId: "stats",
      generatedAt,
    });

    // One feed per backend subscription, so a test can tell a replacement stream from the old one.
    let feeds: Array<ControllableAsyncIterable<WorkspaceStatsSnapshot>>;
    let subscribeSignals: AbortSignal[];
    const mockStatsSubscribe = mock(
      (_input: { workspaceId: string }, options?: { signal?: AbortSignal }) => {
        if (options?.signal) subscribeSignals.push(options.signal);
        const feed = createControllableAsyncIterable<WorkspaceStatsSnapshot>();
        feeds.push(feed);
        return Promise.resolve(feed.iterable);
      }
    );
    // Typed against the real `workspace.stats.subscribe` procedure: a change to its input or
    // snapshot schema fails the typecheck here.
    const statsOverride: TestApiOverrides<APIClient> = {
      workspace: { stats: { subscribe: mockStatsSubscribe } },
    };
    const statsClient = () =>
      ({
        ...mockClient,
        workspace: { ...mockClient.workspace, ...statsOverride.workspace },
      }) as unknown as Parameters<WorkspaceStore["setClient"]>[0];

    beforeEach(() => {
      feeds = [];
      subscribeSignals = [];
      mockStatsSubscribe.mockClear();
      resetStore();
      store.setClient(statsClient());
    });

    const generatedAt = (workspaceId: string) =>
      store.getWorkspaceStatsSnapshot(workspaceId)?.generatedAt;

    it("shares one backend subscription between listeners and shows its snapshots", async () => {
      const workspaceId = "stats-shared";
      const listener = mock(() => undefined);
      createAndAddWorkspace(store, workspaceId, {}, false);
      // Registration alone does not subscribe: no UI shows the stats yet.
      expect(mockStatsSubscribe).not.toHaveBeenCalled();

      store.subscribeStats(workspaceId, listener);
      store.subscribeStats(workspaceId, () => undefined);
      expect(mockStatsSubscribe).toHaveBeenCalledTimes(1);
      expect(mockStatsSubscribe.mock.calls[0][0]).toEqual({ workspaceId });
      expect(store.getWorkspaceStatsSnapshot(workspaceId)).toBeNull();

      feeds[0].push(snapshot(1));
      feeds[0].push(snapshot(2));

      expect(await waitUntil(() => generatedAt(workspaceId) === 2)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it("closes the backend subscription and drops the snapshot after the last listener", async () => {
      const workspaceId = "stats-refcount";
      createAndAddWorkspace(store, workspaceId, {}, false);
      const unsubscribeFirst = store.subscribeStats(workspaceId, () => undefined);
      const unsubscribeSecond = store.subscribeStats(workspaceId, () => undefined);
      feeds[0].push(snapshot(1));
      expect(await waitUntil(() => generatedAt(workspaceId) === 1)).toBe(true);

      unsubscribeFirst();
      expect(subscribeSignals[0].aborted).toBe(false);
      expect(generatedAt(workspaceId)).toBe(1);

      unsubscribeSecond();
      expect(subscribeSignals[0].aborted).toBe(true);
      expect(store.getWorkspaceStatsSnapshot(workspaceId)).toBeNull();

      // A later listener opens a fresh subscription, and its stream delivers.
      store.subscribeStats(workspaceId, () => undefined);
      expect(mockStatsSubscribe).toHaveBeenCalledTimes(2);
      feeds[1].push(snapshot(2));
      expect(await waitUntil(() => generatedAt(workspaceId) === 2)).toBe(true);
    });

    it("ignores an extra unsubscribe call once every listener is gone", () => {
      const workspaceId = "stats-underflow";
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        createAndAddWorkspace(store, workspaceId, {}, false);
        const unsubscribe = store.subscribeStats(workspaceId, () => undefined);
        unsubscribe();

        unsubscribe();
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        // Restore even when an assertion fails, so later tests keep their warnings.
        warn.mockRestore();
      }

      // The count did not go negative: the next listener subscribes again.
      store.subscribeStats(workspaceId, () => undefined);
      expect(mockStatsSubscribe).toHaveBeenCalledTimes(2);
    });

    it("subscribes a listener that came before the workspace was registered", () => {
      store.subscribeStats("stats-unregistered", () => undefined);
      expect(mockStatsSubscribe).not.toHaveBeenCalled();

      createAndAddWorkspace(store, "stats-unregistered", {}, false);
      expect(mockStatsSubscribe).toHaveBeenCalledTimes(1);
    });

    it("subscribes a listener that came before the client", () => {
      store.setClient(null);
      store.subscribeStats("stats-early", () => undefined);
      createAndAddWorkspace(store, "stats-early", {}, false);
      expect(mockStatsSubscribe).not.toHaveBeenCalled();

      store.setClient(statsClient());
      expect(mockStatsSubscribe).toHaveBeenCalledTimes(1);
      expect(mockStatsSubscribe.mock.calls[0][0]).toEqual({ workspaceId: "stats-early" });
    });

    it("closes the subscription when the client changes or the workspace is removed", async () => {
      createAndAddWorkspace(store, "stats-reconnect", {}, false);
      createAndAddWorkspace(store, "stats-removed", {}, false);
      store.subscribeStats("stats-reconnect", () => undefined);
      store.subscribeStats("stats-removed", () => undefined);
      expect(subscribeSignals).toHaveLength(2);

      // A reconnect resubscribes the workspaces that still have listeners.
      store.setClient(statsClient());
      expect(subscribeSignals.map((signal) => signal.aborted)).toEqual([true, true, false, false]);
      const reconnectFeed =
        feeds[
          mockStatsSubscribe.mock.calls.findLastIndex(
            ([input]) => input.workspaceId === "stats-reconnect"
          )
        ];
      reconnectFeed.push(snapshot(3));
      expect(await waitUntil(() => generatedAt("stats-reconnect") === 3)).toBe(true);

      store.removeWorkspace("stats-removed");
      expect(subscribeSignals[3].aborted).toBe(true);
      expect(subscribeSignals[2].aborted).toBe(false);
    });

    it("logs a failed subscription and keeps showing no snapshot", async () => {
      const workspaceId = "stats-error";
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const failure = new Error("stats gone");
        mockStatsSubscribe.mockImplementationOnce(() => Promise.reject(failure));
        createAndAddWorkspace(store, workspaceId, {}, false);
        store.subscribeStats(workspaceId, () => undefined);

        expect(await waitUntil(() => warn.mock.calls.length > 0)).toBe(true);
        // The log carries the error itself, not just a message.
        expect(warn.mock.calls[0]).toContain(failure);
      } finally {
        warn.mockRestore();
      }
      expect(store.getWorkspaceStatsSnapshot(workspaceId)).toBeNull();
    });
  });

  describe("model tracking", () => {
    it("should call onModelUsed when stream starts", async () => {
      // Setup mock stream
      mockChatScript([
        { type: "caught-up", historyReplayStatus: "complete" },
        tick(0),
        {
          type: "stream-start",
          historySequence: 1,
          messageId: "msg1",
          model: "claude-opus-4",
          workspaceId: "test-workspace",
          startTime: Date.now(),
        },
        tick(10),
      ]);

      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS);

      // Wait for async processing
      await tick(20);

      expect(mockOnModelUsed).toHaveBeenCalledWith("claude-opus-4");
    });
  });

  describe("reference stability", () => {
    it("getAllStates() returns new Map on each call", () => {
      const states1 = store.getAllStates();
      const states2 = store.getAllStates();
      // Should return new Map each time (not cached/reactive)
      expect(states1).not.toBe(states2);
      expect(states1).toEqual(states2); // But contents are equal
    });

    it("getWorkspaceState() returns same reference when state hasn't changed", () => {
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS, false);

      const state1 = store.getWorkspaceState("test-workspace");
      const state2 = store.getWorkspaceState("test-workspace");
      expect(state1).toBe(state2);
    });

    it("getWorkspaceSidebarState() returns same reference when WorkspaceState hasn't changed", () => {
      const originalNow = Date.now;
      let now = 1000;
      Date.now = () => now;

      try {
        const workspaceId = "test-workspace";
        createAndAddWorkspace(store, workspaceId);

        const aggregator = store.getAggregator(workspaceId);
        expect(aggregator).toBeDefined();
        if (!aggregator) {
          throw new Error("Expected aggregator to exist");
        }

        const streamStart: StreamStartEvent = {
          type: "stream-start",
          workspaceId,
          messageId: "msg1",
          model: "claude-opus-4",
          historySequence: 1,
          startTime: 500,
          mode: "exec",
        };
        aggregator.handleStreamStart(streamStart);

        const toolStart: ToolCallStartEvent = {
          type: "tool-call-start",
          workspaceId,
          messageId: "msg1",
          toolCallId: "tool1",
          toolName: "test_tool",
          args: {},
          tokens: 0,
          timestamp: 600,
        };
        aggregator.handleToolCallStart(toolStart);

        // Simulate store update (MapStore version bump) after handling events.
        store.bumpState(workspaceId);

        now = 1300;
        const sidebar1 = store.getWorkspaceSidebarState(workspaceId);

        // Advance time without a store bump. Sidebar state should remain stable
        // because it doesn't include timing stats (those use a separate subscription).
        now = 1350;
        const sidebar2 = store.getWorkspaceSidebarState(workspaceId);

        expect(sidebar2).toBe(sidebar1);
      } finally {
        Date.now = originalNow;
      }
    });

    it("syncWorkspaces() does not emit when workspaces unchanged", () => {
      const listener = mock(() => undefined);
      store.subscribe(listener);

      const metadata = new Map<string, FrontendWorkspaceMetadata>();
      store.syncWorkspaces(metadata);
      expect(listener).not.toHaveBeenCalled();

      listener.mockClear();
      store.syncWorkspaces(metadata);
      expect(listener).not.toHaveBeenCalled();
    });

    it("getAggregator does not emit when creating new aggregator (no render side effects)", () => {
      let emitCount = 0;
      const unsubscribe = store.subscribe(() => {
        emitCount++;
      });

      // Add workspace first
      createAndAddWorkspace(store, "test-workspace");

      // Ignore setup emissions so this test only validates getAggregator() side effects.
      emitCount = 0;

      // Simulate what happens during render - component calls getAggregator
      const aggregator1 = store.getAggregator("test-workspace");
      expect(aggregator1).toBeDefined();

      // Should NOT have emitted (would cause "Cannot update component while rendering" error)
      expect(emitCount).toBe(0);

      // Subsequent calls should return same aggregator
      const aggregator2 = store.getAggregator("test-workspace");
      expect(aggregator2).toBe(aggregator1);
      expect(emitCount).toBe(0);

      unsubscribe();
    });
  });

  describe("cache invalidation", () => {
    it("invalidates getWorkspaceState() cache when workspace changes", async () => {
      // Setup mock stream
      mockChatScript([
        { type: "caught-up", historyReplayStatus: "complete" },
        tick(30),
        {
          type: "stream-start",
          historySequence: 1,
          messageId: "msg1",
          model: "claude-sonnet-4",
          workspaceId: "test-workspace",
          startTime: Date.now(),
        },
        tick(10),
      ]);

      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS);

      const state1 = store.getWorkspaceState("test-workspace");

      // Wait for async processing
      await tick(70);

      const state2 = store.getWorkspaceState("test-workspace");
      expect(state1).not.toBe(state2); // Cache should be invalidated
      expect(state2.canInterrupt).toBe(true); // Stream started, so can interrupt
    });

    it("invalidates getAllStates() cache when workspace changes", async () => {
      // Setup mock stream
      mockChatScript([
        { type: "caught-up", historyReplayStatus: "complete" },
        tick(0),
        {
          type: "stream-start",
          historySequence: 1,
          messageId: "msg1",
          model: "claude-sonnet-4",
          workspaceId: "test-workspace",
          startTime: Date.now(),
        },
        tick(10),
      ]);

      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS);

      const states1 = store.getAllStates();

      // Wait for async processing
      await tick(20);

      const states2 = store.getAllStates();
      expect(states1).not.toBe(states2); // Cache should be invalidated
    });

    it("maintains recency based on createdAt for new workspaces", () => {
      const createdAt = new Date("2024-01-01T00:00:00Z").toISOString();
      createAndAddWorkspace(
        store,
        "test-workspace",
        {
          name: "test-workspace",
          projectPath: "/test/project",
          namedWorkspacePath: "/test/project/test-workspace",
          createdAt,
        },
        false
      );

      const recency = store.getWorkspaceRecency();

      // Recency should be based on createdAt
      expect(recency["test-workspace"]).toBe(new Date(createdAt).getTime());
    });

    it("maintains cache when no changes occur", () => {
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS, false);

      const state1 = store.getWorkspaceState("test-workspace");
      const state2 = store.getWorkspaceState("test-workspace");
      const recency1 = store.getWorkspaceRecency();
      const recency2 = store.getWorkspaceRecency();

      // Cached values should return same references
      expect(state1).toBe(state2);
      expect(recency1).toBe(recency2);

      // getAllStates returns new Map each time (not cached)
      const allStates1 = store.getAllStates();
      const allStates2 = store.getAllStates();
      expect(allStates1).not.toBe(allStates2);
      expect(allStates1).toEqual(allStates2);
    });
  });

  describe("race conditions", () => {
    it("properly cleans up workspace on removal", () => {
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS, false);

      // Verify workspace exists
      let allStates = store.getAllStates();
      expect(allStates.size).toBe(1);

      // Remove workspace (clears aggregator and unsubscribes IPC)
      store.removeWorkspace("test-workspace");

      // Verify workspace is completely removed
      allStates = store.getAllStates();
      expect(allStates.size).toBe(0);

      // Verify aggregator is gone
      expect(store.getAggregator("test-workspace")).toBeUndefined();
    });

    it("handles concurrent workspace additions", () => {
      // Add workspaces concurrently
      createAndAddWorkspace(
        store,
        "workspace-1",
        {
          name: "workspace-1",
          projectName: "project-1",
          projectPath: "/project-1",
          namedWorkspacePath: "/path/1",
        },
        false
      );
      createAndAddWorkspace(
        store,
        "workspace-2",
        {
          name: "workspace-2",
          projectName: "project-2",
          projectPath: "/project-2",
          namedWorkspacePath: "/path/2",
        },
        false
      );

      const allStates = store.getAllStates();
      expect(allStates.size).toBe(2);
      expect(allStates.has("workspace-1")).toBe(true);
      expect(allStates.has("workspace-2")).toBe(true);
    });

    it("drops cached state on removal and creates a fresh snapshot after re-add", () => {
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS, false);

      const state1 = store.getWorkspaceState("test-workspace");
      expect(state1).toBeDefined();

      // Remove workspace
      store.removeWorkspace("test-workspace");

      // A removed workspace must be registered again, not served its old cached snapshot.
      expect(() => store.getWorkspaceState("test-workspace")).toThrow();
      createAndAddWorkspace(store, "test-workspace", TEST_WORKSPACE_OPTIONS, false);
      const state2 = store.getWorkspaceState("test-workspace");
      expect(state2).not.toBe(state1);
      expect(state2.loading).toBe(true); // Fresh workspace, not caught up
    });
  });

  it("queued message identity changes when a partial FIFO drain changes visible content", async () => {
    const workspaceId = "queued-message-identity";
    mockChatStreamFor(workspaceId, async function* () {
      yield {
        type: "queued-message-changed",
        workspaceId,
        hasQueuedMessages: true,
        queuedMessages: ["first", "second"],
        displayText: "first\nsecond",
      };
      yield { type: "caught-up", historyReplayStatus: "complete", hasOlderHistory: false };
      await tick(25);
      yield {
        type: "queued-message-changed",
        workspaceId,
        hasQueuedMessages: true,
        queuedMessages: ["second"],
        displayText: "second",
      };
    });

    createAndAddWorkspace(store, workspaceId);
    expect(await waitUntil(() => store.getWorkspaceState(workspaceId).queuedMessage != null)).toBe(
      true
    );
    const firstId = store.getWorkspaceState(workspaceId).queuedMessage?.id;

    expect(
      await waitUntil(
        () =>
          store.getWorkspaceState(workspaceId).queuedMessage?.content === "second" &&
          store.getWorkspaceState(workspaceId).queuedMessage?.id !== firstId
      )
    ).toBe(true);
  });

  describe("bash-output events", () => {
    it("retains live output when bash tool result has no output", async () => {
      const workspaceId = "bash-output-workspace-1";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        bashOutputEvent(workspaceId, "call-1", "out\n"),
        bashOutputEvent(workspaceId, "call-1", "err\n", { isError: true, timestamp: 2 }),
        // Simulate tmpfile overflow: tool result has no output field.
        toolCallEndEvent(
          workspaceId,
          "call-1",
          "bash",
          { success: false, error: "overflow", exitCode: -1, wall_duration_ms: 1 },
          { messageId: "m1", timestamp: 3 }
        ),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const live = store.getBashToolLiveOutput(workspaceId, "call-1");
      expect(live).not.toBeNull();
      if (!live) throw new Error("Expected live output");

      // getSnapshot in useSyncExternalStore requires referential stability when unchanged.
      const liveAgain = store.getBashToolLiveOutput(workspaceId, "call-1");
      expect(liveAgain).toBe(live);

      expect(live.stdout).toContain("out");
      expect(live.stderr).toContain("err");
    });

    it("clears live output when bash tool result includes output", async () => {
      const workspaceId = "bash-output-workspace-2";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        bashOutputEvent(workspaceId, "call-2", "out\n"),
        toolCallEndEvent(
          workspaceId,
          "call-2",
          "bash",
          { success: true, output: "done", exitCode: 0, wall_duration_ms: 1 },
          { messageId: "m2", timestamp: 2 }
        ),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const live = store.getBashToolLiveOutput(workspaceId, "call-2");
      expect(live).toBeNull();
    });

    it("replays pre-caught-up bash output after full replay catches up", async () => {
      const workspaceId = "bash-output-workspace-3";

      mockChatScript([
        bashOutputEvent(workspaceId, "call-3", "buffered\n"),
        Promise.resolve(),
        caughtUpEvent({ replay: "full" }),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const live = store.getBashToolLiveOutput(workspaceId, "call-3");
      expect(live).not.toBeNull();
      if (!live) throw new Error("Expected buffered live output after caught-up");
      expect(live.stdout).toContain("buffered");
    });
  });
  describe("bash-sandbox-approval events", () => {
    it("keeps each waiting call until its wait ends, and names the newest one as latest", async () => {
      const workspaceId = "sandbox-approval-workspace-1";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        sandboxApprovalEvent(workspaceId, "call-old", true, 1),
        sandboxApprovalEvent(workspaceId, "call-new", true, 2),
        sandboxApprovalEvent(workspaceId, "call-done", true, 3),
        sandboxApprovalEvent(workspaceId, "call-done", false, 4),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getBashSandboxApproval(workspaceId, "call-old")?.reason).toBe(
        "reason for call-old"
      );
      expect(store.getBashSandboxApproval(workspaceId, "call-done")).toBeNull();
      expect(store.getLatestBashSandboxApprovalToolCallId(workspaceId)).toBe("call-new");
    });

    // Every replay re-sends the calls still waiting (pending:true) before caught-up, so a
    // reconnect shows exactly those; a call answered while disconnected sends nothing.
    const approvalAfterReconnect = async (
      workspaceId: string,
      replayed: WorkspaceChatMessage[]
    ) => {
      const firstSubscription = createReleaseGate();
      const subscriptions = mockChatReconnectScript((attempt, signal) =>
        attempt === 1
          ? [
              createHistoryMessageEvent("history-1", 1),
              fullCaughtUpEvent(),
              Promise.resolve(),
              streamStartEvent(workspaceId, "msg-sandbox", {
                historySequence: 2,
                startTime: 1_000,
                model: "claude-3-5-sonnet-20241022",
              }),
              sandboxApprovalEvent(workspaceId, "call-wait", true, 1_001),
              firstSubscription.wait,
            ]
          : [
              createHistoryMessageEvent("history-1", 1),
              ...replayed,
              // The same stream still runs, so only the replayed approvals decide the card.
              fullCaughtUpEvent(1, "history-1", { messageId: "msg-sandbox", lastTimestamp: 1_001 }),
              Promise.resolve(),
              () => waitForAbortSignal(signal),
            ]
      );
      createAndAddWorkspace(store, workspaceId);
      expect(
        await waitUntil(() => store.getBashSandboxApproval(workspaceId, "call-wait") !== null)
      ).toBe(true);
      firstSubscription.release();
      expect(await waitUntil(() => subscriptions() === 2)).toBe(true);
      await tick(10);
      return store.getBashSandboxApproval(workspaceId, "call-wait");
    };

    it("shows a waiting call that a replay re-sends", async () => {
      const workspaceId = "sandbox-approval-workspace-2";
      const approval = await approvalAfterReconnect(workspaceId, [
        {
          type: "bash-sandbox-approval",
          workspaceId,
          toolCallId: "call-wait",
          script: "git push",
          reason: "replayed reason",
          pending: true,
          timestamp: 1_001,
        },
      ]);
      expect(approval?.reason).toBe("replayed reason");
    });

    it("drops a waiting call that a replay no longer re-sends", async () => {
      const approval = await approvalAfterReconnect("sandbox-approval-workspace-3", []);
      expect(approval).toBeNull();
    });
  });
  describe("workflow-run-attached events", () => {
    it("exposes the exact workflow run while the workflow tool is running", async () => {
      const workspaceId = "workflow-run-attached-workspace-1";
      const run = createWorkflowRunRecord({ id: "wfr_live", workspaceId });

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        workflowRunAttachedEvent(workspaceId, "call-workflow-1", run.id, 1, run),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-1")).toEqual({
        runId: "wfr_live",
        run,
      });
    });

    it("retains an existing workflow run snapshot when a later attachment omits it", async () => {
      const workspaceId = "workflow-run-attached-workspace-retain-run";
      const run = createWorkflowRunRecord({ id: "wfr_retained", workspaceId });

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        workflowRunAttachedEvent(workspaceId, "call-workflow-retain", run.id, 1, run),
        workflowRunAttachedEvent(workspaceId, "call-workflow-retain", run.id, 2),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-retain")).toEqual({
        runId: "wfr_retained",
        run,
      });
    });

    it("replays pre-caught-up workflow run attachments after full replay catches up", async () => {
      const workspaceId = "workflow-run-attached-workspace-2";
      const run = createWorkflowRunRecord({ id: "wfr_replayed", workspaceId });

      mockChatScript([
        workflowRunAttachedEvent(workspaceId, "call-workflow-2", run.id, 1, run),
        Promise.resolve(),
        { type: "caught-up", historyReplayStatus: "complete", replay: "full" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-2")).toEqual({
        runId: "wfr_replayed",
        run,
      });
    });

    it("keeps workflow run attachment hints when a background resume result omits the run", async () => {
      const workspaceId = "workflow-run-attached-workspace-keep-after-result";
      const run = createWorkflowRunRecord({
        id: "wfr_keep_after_result",
        workspaceId,
        status: "interrupted",
      });

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        workflowRunAttachedEvent(workspaceId, "call-workflow-keep", run.id, 1, run),
        toolCallEndEvent(
          workspaceId,
          "call-workflow-keep",
          "workflow_resume",
          { status: "running", runId: run.id, result: null, mode: "resume" },
          { messageId: "m-workflow-keep", timestamp: 2 }
        ),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-keep")).toEqual({
        runId: run.id,
        run,
      });
    });

    it("clears workflow run attachment hints when the workflow tool result arrives", async () => {
      const workspaceId = "workflow-run-attached-workspace-3";
      const run = createWorkflowRunRecord({ id: "wfr_cleared", workspaceId });

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        workflowRunAttachedEvent(workspaceId, "call-workflow-3", run.id, 1, run),
        toolCallEndEvent(
          workspaceId,
          "call-workflow-3",
          "workflow_run",
          { status: "completed", runId: run.id, result: null, run },
          { messageId: "m-workflow-3", timestamp: 2 }
        ),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-3")).toBeNull();
    });
  });

  describe("live tool state after a delete", () => {
    const runningToolPart = (toolCallId: string, toolName: string) => ({
      type: "dynamic-tool" as const,
      toolCallId,
      toolName,
      state: "input-available" as const,
      input: {},
    });

    it("prunes live bash output and workflow runs of deleted tool calls and keeps the rest", async () => {
      const workspaceId = "live-tool-state-delete";
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);
      const run = createWorkflowRunRecord({ id: "wfr_live_delete", workspaceId });

      await send(
        caughtUpEvent(),
        {
          type: "message",
          id: "kept-turn",
          role: "assistant",
          parts: [
            runningToolPart("call-bash-kept", "bash"),
            {
              ...runningToolPart("call-bash-bridging", "bash"),
              // A bash row's bridged calls key their live state by their own ids.
              nestedCalls: [
                {
                  toolCallId: "call-nested-workflow",
                  toolName: "workflow_run",
                  state: "input-available",
                },
              ],
            },
          ],
          metadata: { historySequence: 1, timestamp: 1 },
        },
        {
          type: "message",
          id: "deleted-turn",
          role: "assistant",
          parts: [
            runningToolPart("call-bash-deleted", "bash"),
            runningToolPart("call-workflow-deleted", "workflow_run"),
          ],
          metadata: { historySequence: 2, timestamp: 2 },
        },
        bashOutputEvent(workspaceId, "call-bash-kept", "kept output"),
        bashOutputEvent(workspaceId, "call-bash-deleted", "deleted output"),
        workflowRunAttachedEvent(workspaceId, "call-nested-workflow", run.id, 3, run),
        workflowRunAttachedEvent(workspaceId, "call-workflow-deleted", run.id, 4, run)
      );
      expect(store.getBashToolLiveOutput(workspaceId, "call-bash-deleted")).not.toBeNull();
      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-deleted")).not.toBeNull();

      await send({ type: "delete", historySequences: [2] });

      expect(store.getBashToolLiveOutput(workspaceId, "call-bash-deleted")).toBeNull();
      expect(store.getWorkflowToolLiveRun(workspaceId, "call-workflow-deleted")).toBeNull();
      expect(store.getBashToolLiveOutput(workspaceId, "call-bash-kept")).not.toBeNull();
      expect(store.getWorkflowToolLiveRun(workspaceId, "call-nested-workflow")).toEqual({
        runId: run.id,
        run,
      });
    });
  });

  describe("parallel-slot-wait events", () => {
    const slotWaitEvent = (
      workspaceId: string,
      toolCallId: string,
      place: number | null,
      timestamp: number
    ): WorkspaceChatMessage => ({
      type: "parallel-slot-wait",
      workspaceId,
      toolCallId,
      wait: place === null ? null : { place, running: 8, maxParallel: 8 },
      timestamp,
    });

    it("shows a waiting task call's latest place until it stops waiting or ends", async () => {
      const workspaceId = "slot-wait-workspace-1";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        slotWaitEvent(workspaceId, "call-moving", 2, 1),
        slotWaitEvent(workspaceId, "call-moving", 1, 2),
        slotWaitEvent(workspaceId, "call-started", 3, 3),
        slotWaitEvent(workspaceId, "call-started", null, 4),
        slotWaitEvent(workspaceId, "call-ended", 4, 5),
        toolCallEndEvent(workspaceId, "call-ended", "task", { status: "running", taskId: "t" }),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getTaskToolParallelSlotWait(workspaceId, "call-moving")).toEqual({
        place: 1,
        running: 8,
        maxParallel: 8,
      });
      expect(store.getTaskToolParallelSlotWait(workspaceId, "call-started")).toBeNull();
      expect(store.getTaskToolParallelSlotWait(workspaceId, "call-ended")).toBeNull();
    });

    // Every replay re-sends the calls still waiting before caught-up, so a reconnect shows their
    // current place; a call that stopped waiting while disconnected sends nothing.
    const waitAfterReconnect = async (workspaceId: string, replayed: WorkspaceChatMessage[]) => {
      const firstSubscription = createReleaseGate();
      const subscriptions = mockChatReconnectScript((attempt, signal) =>
        attempt === 1
          ? [
              createHistoryMessageEvent("history-1", 1),
              fullCaughtUpEvent(),
              Promise.resolve(),
              streamStartEvent(workspaceId, "msg-slot", {
                historySequence: 2,
                startTime: 1_000,
                model: "claude-3-5-sonnet-20241022",
              }),
              slotWaitEvent(workspaceId, "call-wait", 3, 1_001),
              firstSubscription.wait,
            ]
          : [
              createHistoryMessageEvent("history-1", 1),
              ...replayed,
              fullCaughtUpEvent(1, "history-1", { messageId: "msg-slot", lastTimestamp: 1_001 }),
              Promise.resolve(),
              () => waitForAbortSignal(signal),
            ]
      );
      createAndAddWorkspace(store, workspaceId);
      expect(
        await waitUntil(() => store.getTaskToolParallelSlotWait(workspaceId, "call-wait") !== null)
      ).toBe(true);
      firstSubscription.release();
      expect(await waitUntil(() => subscriptions() === 2)).toBe(true);
      await tick(10);
      return store.getTaskToolParallelSlotWait(workspaceId, "call-wait");
    };

    it("shows the place a replay re-sends", async () => {
      const workspaceId = "slot-wait-workspace-2";
      const wait = await waitAfterReconnect(workspaceId, [
        slotWaitEvent(workspaceId, "call-wait", 1, 1_002),
      ]);
      expect(wait?.place).toBe(1);
    });

    it("drops a wait that a replay no longer re-sends", async () => {
      expect(await waitAfterReconnect("slot-wait-workspace-3", [])).toBeNull();
    });
  });

  describe("task-created events", () => {
    it("exposes live taskId while the task tool is running", async () => {
      const workspaceId = "task-created-workspace-1";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        taskCreatedEvent(workspaceId, "call-task-1", "child-workspace-1", 1),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getTaskToolLiveTaskIds(workspaceId, "call-task-1")).toEqual([
        "child-workspace-1",
      ]);
    });

    it("accumulates multiple live taskIds for best-of task tool calls", async () => {
      const workspaceId = "task-created-workspace-best-of";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        taskCreatedEvent(workspaceId, "call-task-best-of", "child-workspace-1", 1),
        taskCreatedEvent(workspaceId, "call-task-best-of", "child-workspace-2", 2),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getTaskToolLiveTaskIds(workspaceId, "call-task-best-of")).toEqual([
        "child-workspace-1",
        "child-workspace-2",
      ]);
    });

    it("clears live taskId on task tool-call-end", async () => {
      const workspaceId = "task-created-workspace-2";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        taskCreatedEvent(workspaceId, "call-task-2", "child-workspace-2", 1),
        toolCallEndEvent(
          workspaceId,
          "call-task-2",
          "task",
          { status: "queued", taskId: "child-workspace-2" },
          { messageId: "m-task-2", timestamp: 2 }
        ),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getTaskToolLiveTaskIds(workspaceId, "call-task-2")).toBeNull();
    });

    it("keeps no live taskId for a spawn through `xum tool`, which no tool-call-end clears", async () => {
      const workspaceId = "task-created-workspace-bridged";

      mockChatScript([
        caughtUpEvent(),
        Promise.resolve(),
        taskCreatedEvent(workspaceId, "xumtool-spawn", "child-workspace-3", 1),
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      expect(store.getTaskToolLiveTaskIds(workspaceId, "xumtool-spawn")).toBeNull();
    });

    it("clears stale active stream context when since replay reports a different stream", async () => {
      const workspaceId = "task-created-workspace-5";
      const firstSubscription = createReleaseGate();
      const getSubscriptionCount = mockChatReconnectScript((subscriptionCount) =>
        subscriptionCount === 1
          ? [
              createHistoryMessageEvent("history-1", 1),
              fullCaughtUpEvent(),
              Promise.resolve(),
              streamStartEvent(workspaceId, "msg-old-stream", {
                historySequence: 2,
                startTime: 1_000,
                model: "claude-3-5-sonnet-20241022",
              }),
              bashOutputEvent(workspaceId, "call-bash-5", "old-stream-output\n", {
                timestamp: 1_001,
              }),
              taskCreatedEvent(workspaceId, "call-task-5", "child-workspace-5", 1_002),
              firstSubscription.wait,
            ]
          : [
              // Since replay re-sends the cursor-boundary row before caught-up.
              createHistoryMessageEvent("history-1", 1),
              sinceCaughtUpEvent(1, "history-1", {
                messageId: "msg-new-stream",
                lastTimestamp: 2_000,
              }),
              Promise.resolve(),
              streamStartEvent(workspaceId, "msg-new-stream", {
                historySequence: 2,
                model: "claude-3-5-sonnet-20241022",
                startTime: 2_000,
              }),
            ]
      );

      createAndAddWorkspace(store, workspaceId);

      const seededOldStream = await waitUntil(() => {
        return (
          store.getAggregator(workspaceId)?.getOnChatCursor()?.stream?.messageId ===
          "msg-old-stream"
        );
      });
      expect(seededOldStream).toBe(true);
      expect(store.getBashToolLiveOutput(workspaceId, "call-bash-5")?.stdout).toContain(
        "old-stream-output"
      );
      expect(store.getTaskToolLiveTaskIds(workspaceId, "call-task-5")).toEqual([
        "child-workspace-5",
      ]);

      firstSubscription.release();

      const switchedToNewStream = await waitUntil(() => {
        return (
          getSubscriptionCount() >= 2 &&
          store.getAggregator(workspaceId)?.getOnChatCursor()?.stream?.messageId ===
            "msg-new-stream" &&
          store.getBashToolLiveOutput(workspaceId, "call-bash-5") === null &&
          store.getTaskToolLiveTaskIds(workspaceId, "call-task-5") === null
        );
      });
      expect(switchedToNewStream).toBe(true);
    });

    it("reuses the server-issued cursor verbatim on the next subscription", async () => {
      const workspaceId = "cursor-reuse-workspace";
      const serverCursor = {
        messageId: "history-7",
        historySequence: 7,
        oldestHistorySequence: 3,
        priorHistoryFingerprint: "0badf00d",
      };
      const firstSubscription = createReleaseGate();
      const requestedModes: unknown[] = [];
      let subscriptionCount = 0;

      mockOnChat.mockImplementation(async function* (
        input?: { workspaceId: string; mode?: unknown },
        _options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        subscriptionCount += 1;
        requestedModes.push(input?.mode);
        if (subscriptionCount === 1) {
          yield createHistoryMessageEvent("history-7", 7);
          yield caughtUpEvent({ replay: "full", cursor: { history: serverCursor } });
          await firstSubscription.wait;
          return;
        }
        yield createHistoryMessageEvent("history-7", 7);
        yield caughtUpEvent({ replay: "since", cursor: { history: serverCursor } });
      });

      createAndAddWorkspace(store, workspaceId);

      const hydrated = await waitUntil(
        () => store.getAggregator(workspaceId)?.getAllMessages().length === 1
      );
      expect(hydrated).toBe(true);
      expect(requestedModes[0]).toBeUndefined();

      firstSubscription.release();

      const resubscribed = await waitUntil(() => subscriptionCount >= 2);
      expect(resubscribed).toBe(true);
      // The client must not recompute any cursor fields; the server-issued cursor is
      // reused verbatim (fingerprint included).
      expect(requestedModes[1]).toEqual({
        type: "since",
        cursor: { history: serverCursor },
      });
    });

    it("forces a full resubscribe when caught-up carries no cursor", async () => {
      const workspaceId = "cursor-missing-workspace";
      const firstSubscription = createReleaseGate();
      const requestedModes: unknown[] = [];
      let subscriptionCount = 0;

      mockOnChat.mockImplementation(async function* (
        input?: { workspaceId: string; mode?: unknown },
        _options?: { signal?: AbortSignal }
      ): AsyncGenerator<WorkspaceChatMessage, void, unknown> {
        subscriptionCount += 1;
        requestedModes.push(input?.mode);
        // Replay failures make the server omit the cursor from caught-up.
        yield createHistoryMessageEvent("history-1", 1);
        yield caughtUpEvent({ replay: "full" });
        if (subscriptionCount === 1) {
          await firstSubscription.wait;
        }
      });

      createAndAddWorkspace(store, workspaceId);

      const hydrated = await waitUntil(
        () => store.getAggregator(workspaceId)?.getAllMessages().length === 1
      );
      expect(hydrated).toBe(true);

      firstSubscription.release();

      const resubscribed = await waitUntil(() => subscriptionCount >= 2);
      expect(resubscribed).toBe(true);
      expect(requestedModes[1]).toBeUndefined();
    });

    it("uses compaction boundary context usage when it is the newest usage in the active epoch", async () => {
      const workspaceId = "boundary-context-usage-workspace";

      mockChatScript([
        Promise.resolve(),
        {
          type: "message",
          id: "pre-boundary-assistant",
          role: "assistant",
          parts: [{ type: "text", text: "Older context usage" }],
          metadata: {
            historySequence: 1,
            timestamp: 1,
            model: "claude-3-5-sonnet-20241022",
            contextUsage: { inputTokens: 999, outputTokens: 10, totalTokens: undefined },
          },
        },
        {
          type: "message",
          id: "compaction-boundary-summary",
          role: "assistant",
          parts: [{ type: "text", text: "Compacted summary" }],
          metadata: {
            historySequence: 2,
            timestamp: 2,
            model: "claude-3-5-sonnet-20241022",
            compacted: "idle",
            compactionBoundary: true,
            compactionEpoch: 1,
            contextUsage: { inputTokens: 42, outputTokens: 0, totalTokens: undefined },
          },
        },
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const usage = store.getWorkspaceUsage(workspaceId);
      expect(usage.lastContextUsage?.input.tokens).toBe(42);
      expect(usage.lastContextUsage?.output.tokens).toBe(0);
      expect(usage.lastContextUsage?.model).toBe("claude-3-5-sonnet-20241022");
    });

    it("derives per-turn prompt-cache health from completed assistant turns, newest first", async () => {
      const workspaceId = "turn-cache-health-workspace";
      const assistantTurn = (
        id: string,
        historySequence: number,
        cache: { read: number; write: number }
      ) => ({
        type: "message" as const,
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: {
          historySequence,
          timestamp: historySequence,
          model: "anthropic:claude-sonnet-5-5",
          usage: {
            inputTokens: 1_000 + cache.read + cache.write,
            cachedInputTokens: cache.read,
            outputTokens: 10,
          },
          providerMetadata: { anthropic: { cacheCreationInputTokens: cache.write } },
        },
      });

      mockChatScript([
        Promise.resolve(),
        assistantTurn("cold-turn", 1, { read: 0, write: 30_000 }),
        {
          type: "message",
          id: "user-turn",
          role: "user",
          parts: [{ type: "text", text: "next" }],
          metadata: { historySequence: 2, timestamp: 2 },
        },
        assistantTurn("warm-turn", 3, { read: 29_000, write: 1_000 }),
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
      expect(turns.map((turn) => [turn.messageId, turn.coldStart])).toEqual([
        ["warm-turn", false],
        ["cold-turn", true],
      ]);
      expect(turns[0].readRatio).toBeCloseTo(29_000 / 31_000, 12);
      expect(turns[1].rewriteCostUsd).toBeGreaterThan(0);
    });

    it("does not price a legacy custom-model turn through the live provider mapping", async () => {
      const workspaceId = "turn-cache-health-live-mapping";
      // The live config maps the custom model to a priced one; the persisted row has no
      // record-time metadataModel, so (as in the session-usage rebuild) it stays unpriced.
      mockGetProvidersConfig.mockResolvedValueOnce({
        ollama: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          models: [{ id: "custom", mappedToModel: "anthropic:claude-sonnet-5-5" }],
        },
      });
      const assistantRow = (id: string, historySequence: number, metadataModel?: string) => ({
        type: "message" as const,
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: {
          historySequence,
          timestamp: historySequence,
          model: "ollama:custom",
          ...(metadataModel !== undefined ? { metadataModel } : {}),
          usage: { inputTokens: 31_000, cachedInputTokens: 0, outputTokens: 10 },
          providerMetadata: { anthropic: { cacheCreationInputTokens: 30_000 } },
        },
      });

      mockChatScript([
        Promise.resolve(),
        assistantRow("legacy-turn", 1),
        assistantRow("pinned-turn", 2, "anthropic:claude-sonnet-5-5"),
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      providerConfigChanges.push(undefined);
      await tick(10);
      // The pushed change refetched the config, so the mapping is live in the store.
      expect(mockGetProvidersConfig.mock.calls.length).toBeGreaterThanOrEqual(2);

      const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
      expect(turns.map((turn) => [turn.messageId, turn.rewriteCostUsd !== undefined])).toEqual([
        ["pinned-turn", true],
        ["legacy-turn", false],
      ]);
    });

    it("leaves a fork's inherited turns out of its prompt-cache table", async () => {
      const workspaceId = "turn-cache-health-fork";
      const FORKED_AT = 5_000;
      mockGetSessionUsage.mockImplementation((input) =>
        Promise.resolve(
          input.workspaceId === workspaceId
            ? { byModel: {}, version: 1, forkedAt: FORKED_AT }
            : undefined
        )
      );
      const assistantRow = (id: string, historySequence: number, timestamp: number) => ({
        type: "message" as const,
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: {
          historySequence,
          timestamp,
          model: "anthropic:claude-sonnet-5-5",
          usage: { inputTokens: 31_000, cachedInputTokens: 0, outputTokens: 10 },
          providerMetadata: { anthropic: { cacheCreationInputTokens: 30_000 } },
        },
      });

      mockChatScript([
        Promise.resolve(),
        assistantRow("inherited-turn", 1, FORKED_AT - 1),
        assistantRow("inherited-last-turn", 2, FORKED_AT),
        // An edit of an inherited message in the fork reuses a lower history sequence.
        assistantRow("own-turn", 2, FORKED_AT + 1),
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      try {
        createAndAddWorkspace(store, workspaceId);
        await tick(10);
        expect(mockGetSessionUsage).toHaveBeenCalledWith({ workspaceId });

        const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
        expect(turns.map((turn) => turn.messageId)).toEqual(["own-turn"]);
      } finally {
        mockGetSessionUsage.mockImplementation(() => Promise.resolve(undefined));
      }
    });

    it("leaves a legacy turn without a record-time model unpriced instead of using the current model", async () => {
      const workspaceId = "turn-cache-health-legacy-model";
      const assistantRow = (id: string, historySequence: number, model?: string) => ({
        type: "message" as const,
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: {
          historySequence,
          timestamp: historySequence,
          ...(model !== undefined ? { model } : {}),
          usage: { inputTokens: 31_000, cachedInputTokens: 0, outputTokens: 10 },
          providerMetadata: { anthropic: { cacheCreationInputTokens: 30_000 } },
        },
      });

      mockChatScript([
        Promise.resolve(),
        assistantRow("legacy-turn", 1),
        // The newest row makes Sonnet 5.5 the workspace's current (priced) model.
        assistantRow("priced-turn", 2, "anthropic:claude-sonnet-5-5"),
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
      expect(turns.map((turn) => turn.messageId)).toEqual(["priced-turn", "legacy-turn"]);
      expect(turns[0].rewriteCostUsd).toBeGreaterThan(0);
      expect(turns[1].cacheWriteTokens).toBe(30_000);
      expect(turns[1].rewriteCostUsd).toBeUndefined();
    });

    it("counts tool-model usage in a turn's cache health and skips compaction summaries", async () => {
      const workspaceId = "turn-cache-health-tools-workspace";
      const MODEL = "anthropic:claude-sonnet-5-5";
      const coldToolUsage = {
        toolName: "task",
        model: MODEL,
        usage: { inputTokens: 31_000, cachedInputTokens: 0, outputTokens: 10 },
        providerMetadata: { anthropic: { cacheCreationInputTokens: 30_000 } },
      };
      const assistantRow = (id: string, historySequence: number, metadata: object) => ({
        type: "message" as const,
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: id }],
        metadata: { historySequence, timestamp: historySequence, model: MODEL, ...metadata },
      });

      mockChatScript([
        Promise.resolve(),
        assistantRow("tool-only-turn", 1, { toolModelUsages: [coldToolUsage] }),
        assistantRow("mixed-turn", 2, {
          usage: { inputTokens: 31_000, cachedInputTokens: 29_000, outputTokens: 10 },
          providerMetadata: { anthropic: { cacheCreationInputTokens: 1_000 } },
          toolModelUsages: [coldToolUsage],
        }),
        // CompactionHandler keeps the summary's usage but strips its providerMetadata.
        assistantRow("compaction-summary", 3, {
          usage: { inputTokens: 40_000, cachedInputTokens: 0, outputTokens: 500 },
          compacted: "user",
          compactionBoundary: true,
          compactionEpoch: 1,
        }),
        { type: "caught-up", historyReplayStatus: "complete" },
      ]);

      createAndAddWorkspace(store, workspaceId);
      await tick(10);

      const turns = store.getWorkspaceUsage(workspaceId).recentTurnCacheHealth ?? [];
      expect(turns.map((turn) => [turn.messageId, turn.cacheWriteTokens, turn.coldStart])).toEqual([
        ["mixed-turn", 31_000, false],
        ["tool-only-turn", 30_000, true],
      ]);
    });
  });

  // The Costs tab's consumer breakdown comes from the token-stats cache persisted in
  // session-usage.json when it still matches the history; otherwise the store recounts.
  describe("consumer breakdown from the token-stats cache", () => {
    const MODEL = "anthropic:claude-opus-4-5";
    const CACHED_CONSUMERS = [{ name: "User", tokens: 42, percentage: 100 }];

    const tokenStatsCache = (history: { messageCount: number; maxHistorySequence?: number }) => ({
      version: 1 as const,
      computedAt: 1,
      // The beforeEach store loads an empty provider config.
      providersConfigVersion: computeProvidersConfigFingerprint({}),
      model: MODEL,
      tokenizerName: "cached-tokenizer",
      history,
      consumers: CACHED_CONSUMERS,
      totalTokens: 42,
    });

    /** Replay a two-message history (sequences 3 and 7) after the session usage loaded. */
    const replayHistory = async (
      workspaceId: string,
      cache: ReturnType<typeof tokenStatsCache>
    ) => {
      mockGetSessionUsage.mockImplementation((input: { workspaceId: string }) =>
        Promise.resolve(
          input.workspaceId === workspaceId
            ? { byModel: {}, tokenStatsCache: cache, version: 1 as const }
            : undefined
        )
      );
      mockChatScript(
        [
          // Hold the replay until the cache is in memory, so catch-up can use it.
          waitUntil(() => store.isSessionUsageKnown(workspaceId)).then(() => tick(10)),
          createHistoryMessageEvent("user-1", 3),
          {
            type: "message",
            id: "assistant-1",
            role: "assistant",
            parts: [{ type: "text", text: "reply" }],
            metadata: { historySequence: 7, timestamp: 7, model: MODEL },
          },
          caughtUpEvent(),
        ],
        { keepOpen: true }
      );
      createAndAddWorkspace(store, workspaceId);
      expect(await waitUntil(() => store.getWorkspaceState(workspaceId).loading === false)).toBe(
        true
      );
    };

    it("shows the cached breakdown when the history still matches it", async () => {
      const workspaceId = "consumers-cache-hit";
      await replayHistory(workspaceId, tokenStatsCache({ messageCount: 2, maxHistorySequence: 7 }));

      expect(store.getWorkspaceConsumers(workspaceId)).toEqual({
        consumers: CACHED_CONSUMERS,
        tokenizerName: "cached-tokenizer",
        totalTokens: 42,
        topFilePaths: undefined,
        isCalculating: false,
      });
    });

    it("recounts when the newest history sequence differs from the cached one", async () => {
      // Same message count, but the history changed: the cache saw sequence 5 as newest.
      const workspaceId = "consumers-cache-stale-sequence";
      await replayHistory(workspaceId, tokenStatsCache({ messageCount: 2, maxHistorySequence: 5 }));

      const state = store.getWorkspaceConsumers(workspaceId);
      expect(state.isCalculating).toBe(true);
      expect(state.consumers).toEqual([]);
    });

    it("recounts when the cache saw a different number of messages", async () => {
      const workspaceId = "consumers-cache-stale-count";
      await replayHistory(workspaceId, tokenStatsCache({ messageCount: 3, maxHistorySequence: 7 }));

      expect(store.getWorkspaceConsumers(workspaceId).isCalculating).toBe(true);
    });

    it("trusts the message count when the cache has no history sequence", async () => {
      const workspaceId = "consumers-cache-count-only";
      await replayHistory(workspaceId, tokenStatsCache({ messageCount: 2 }));

      expect(store.getWorkspaceConsumers(workspaceId)).toMatchObject({
        consumers: CACHED_CONSUMERS,
        isCalculating: false,
      });
    });

    it("recounts on the next read after a provider config change drops the cache", async () => {
      const workspaceId = "consumers-cache-config-change";
      await replayHistory(workspaceId, tokenStatsCache({ messageCount: 2, maxHistorySequence: 7 }));
      expect(store.getWorkspaceConsumers(workspaceId).isCalculating).toBe(false);

      // A new fingerprint invalidates the breakdown and the persisted cache.
      mockGetProvidersConfig.mockResolvedValueOnce({
        ollama: { apiKeySet: false, isEnabled: true, isConfigured: true },
      });
      providerConfigChanges.push(undefined);

      // The reads themselves schedule the recount: nothing else re-triggers it.
      expect(await waitUntil(() => store.getWorkspaceConsumers(workspaceId).isCalculating)).toBe(
        true
      );
      expect(store.getWorkspaceConsumers(workspaceId).consumers).toEqual([]);
    });
  });

  describe("mergeTimelineEvents", () => {
    const event = (seq: number) => ({
      v: 1 as const,
      seq,
      id: `event-${seq}`,
      ts: seq,
      kind: "turn.completed",
      source: { system: "workspace" as const },
    });

    it("prepends newer live batches without reordering retained history", () => {
      const newest = [event(6), event(5)];
      const retained = [event(4), event(3), event(2)];

      expect(mergeTimelineEvents(newest, retained).map((item) => item.seq)).toEqual([
        6, 5, 4, 3, 2,
      ]);
    });

    it("normalizes queued live batches that arrive oldest-first", () => {
      const queuedLive = [event(5), event(6)];
      const retained = [event(4), event(3), event(2)];

      expect(mergeTimelineEvents(queuedLive, retained).map((item) => item.seq)).toEqual([
        6, 5, 4, 3, 2,
      ]);
    });

    it("appends older pages without reordering retained history", () => {
      const retained = [event(6), event(5), event(4)];
      const older = [event(3), event(2)];

      expect(mergeTimelineEvents(retained, older).map((item) => item.seq)).toEqual([6, 5, 4, 3, 2]);
    });

    it("falls back to dedupe and ordering for overlapping batches", () => {
      expect(
        mergeTimelineEvents([event(5), event(3)], [event(4), event(3)]).map((item) => item.seq)
      ).toEqual([5, 4, 3]);
    });
  });

  describe("getWorkspaceLastUserPromptInfo", () => {
    /** Open the workspace's chat, catch up, and stream `rows` in as live user messages. */
    const seedUserMessages = async (
      workspaceId: string,
      rows: Array<{ id: string; text: string }>
    ) => {
      const send = openChat(workspaceId);
      createAndAddWorkspace(store, workspaceId);
      await send(
        caughtUpEvent(),
        ...rows.map(
          (row, index): WorkspaceChatMessage => ({
            type: "message",
            id: row.id,
            role: "user",
            parts: [{ type: "text", text: row.text }],
            metadata: {
              historySequence: index + 1,
              timestamp: (index + 1) * 1_000,
            },
          })
        )
      );
      return send;
    };

    it("returns the most recent typed prompt", async () => {
      const workspaceId = "last-prompt-basic";
      await seedUserMessages(workspaceId, [
        { id: "u1", text: "first prompt" },
        { id: "u2", text: "second prompt" },
      ]);

      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe("second prompt");
    });

    it("keeps scanning past an attachment-only turn with empty text", async () => {
      const workspaceId = "last-prompt-attachment-only";
      await seedUserMessages(workspaceId, [
        { id: "u1", text: "describe this screenshot" },
        { id: "u2", text: "   " },
      ]);

      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe(
        "describe this screenshot"
      );
    });

    it("keeps scanning past a staged-attachment notice", async () => {
      const workspaceId = "last-prompt-staged-notice";
      const notice = buildStagedAttachmentNotice([
        {
          kind: "staged",
          id: "csv-1",
          filename: "data.csv",
          mediaType: "text/csv",
          sizeBytes: 34,
          stagedPath: ".mux/user-attachments/id/data.csv",
        },
      ]);
      await seedUserMessages(workspaceId, [
        { id: "u1", text: "summarize the attached data" },
        { id: "u2", text: notice.trimStart() },
      ]);

      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe(
        "summarize the attached data"
      );
    });

    it("returns null when every user turn is empty", async () => {
      const workspaceId = "last-prompt-all-empty";
      await seedUserMessages(workspaceId, [{ id: "u1", text: "" }]);

      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)).toBeNull();
    });

    it("does not invalidate the footer prompt projection for assistant stream deltas", async () => {
      const workspaceId = "last-prompt-stream-deltas";
      const send = await seedUserMessages(workspaceId, [{ id: "u1", text: "first prompt" }]);
      const listener = mock(() => undefined);
      const unsubscribe = store.subscribeLastUserPrompt(workspaceId, listener);
      const snapshot = store.getWorkspaceLastUserPromptSnapshot(workspaceId);

      await send({
        type: "stream-start",
        workspaceId,
        messageId: "assistant-1",
        model: "claude-haiku-3.5",
        historySequence: 2,
        startTime: 2_000,
      });
      await send({
        type: "stream-delta",
        workspaceId,
        messageId: "assistant-1",
        delta: "working",
        tokens: 2,
        timestamp: 2_100,
      });

      expect(listener).not.toHaveBeenCalled();
      expect(store.getWorkspaceLastUserPromptSnapshot(workspaceId)).toBe(snapshot);
      unsubscribe();
    });

    it("holds the history epoch steady while messages stream in", async () => {
      const workspaceId = "last-prompt-epoch-stable";
      const send = await seedUserMessages(workspaceId, [{ id: "u1", text: "first prompt" }]);
      const epoch = store.getWorkspaceHistoryEpoch(workspaceId);

      await send({
        type: "message",
        id: "u2",
        role: "user",
        parts: [{ type: "text", text: "second prompt" }],
        metadata: { historySequence: 2, timestamp: 2_000 },
      });

      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe("second prompt");
      expect(store.getWorkspaceHistoryEpoch(workspaceId)).toBe(epoch);
    });

    it("advances the history epoch when rows this window never held are deleted", async () => {
      const workspaceId = "last-prompt-epoch-clear";
      const send = await seedUserMessages(workspaceId, [{ id: "u1", text: "first prompt" }]);
      const epoch = store.getWorkspaceHistoryEpoch(workspaceId);

      await send({
        type: "delete",
        historySequences: [99],
      });

      expect(store.getWorkspaceHistoryEpoch(workspaceId)).toBeGreaterThan(epoch);
      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)?.text).toBe("first prompt");
    });

    it("advances the history epoch when a full replay replaces the transcript", async () => {
      const workspaceId = "last-prompt-epoch-replay";
      await seedUserMessages(workspaceId, [{ id: "u1", text: "first prompt" }]);
      const epoch = store.getWorkspaceHistoryEpoch(workspaceId);

      store.getAggregator(workspaceId)!.loadHistoricalMessages([], false, { mode: "replace" });

      expect(store.getWorkspaceHistoryEpoch(workspaceId)).toBeGreaterThan(epoch);
      expect(store.getWorkspaceLastUserPromptInfo(workspaceId)).toBeNull();
    });
  });

  describe("bridged calls (bash-only)", () => {
    const workspaceId = "bridge-call-replay";
    type ChatAttempt = ControllableAsyncIterable<WorkspaceChatMessage>;
    let attempts: ChatAttempt[];
    const todos = (content: string) => [{ content, status: "in_progress" as const }];

    beforeEach(() => {
      attempts = [];
      mockOnChat.mockImplementation(async function* (_input, options) {
        const events = createControllableAsyncIterable<WorkspaceChatMessage>();
        attempts.push(events);
        options?.signal?.addEventListener("abort", () => events.close(), { once: true });
        yield* events.iterable;
      });
    });

    const attempt = async (ordinal: number): Promise<ChatAttempt> => {
      if (ordinal === 1) createAndAddWorkspace(store, workspaceId);
      else attempts[ordinal - 2].close();
      expect(await waitUntil(() => attempts.length >= ordinal)).toBe(true);
      return attempts[ordinal - 1];
    };
    const push = (events: ChatAttempt, ...messages: WorkspaceChatMessage[]) => {
      for (const message of messages) events.push(message);
    };

    const bashRow = (id: string, historySequence: number): WorkspaceChatMessage => ({
      type: "message",
      id,
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolCallId: `${id}-bash`,
          toolName: "bash",
          state: "output-available",
          input: { command: "xum tool todo_write", description: "Plan" },
          output: { success: true, output: "ok", exitCode: 0, wall_duration_ms: 5 },
        },
      ],
      metadata: { historySequence, timestamp: historySequence },
    });

    const todoCall = (
      messageId: string,
      content: string,
      options: { replay?: boolean; ended?: boolean } = {}
    ): WorkspaceChatMessage => ({
      type: "bridge-call",
      workspaceId,
      ...(options.replay === false ? {} : { replay: true }),
      call: {
        callId: `xumtool-${messageId}`,
        messageId,
        parentToolCallId: `${messageId}-bash`,
        toolName: "todo_write",
        input: { todos: todos(content) },
        ts: 1,
        processId: null,
        work: null,
        result:
          options.ended === false
            ? null
            : { output: { success: true, count: 1 }, ui_only: null, ok: true, ts: 2 },
      },
    });

    const bridgedNames = (messageId: string) => {
      const row = store
        .getWorkspaceState(workspaceId)
        .messages.find(
          (message) => message.type === "tool" && message.toolCallId === `${messageId}-bash`
        );
      return row?.type === "tool"
        ? (row.nestedCalls ?? []).map((call) => [call.toolName, call.state])
        : null;
    };
    const caughtUp = () => store.getWorkspaceState(workspaceId).isTranscriptCaughtUp;

    it("applies a replay's side-log records before its rows: the card lists them and the todo panel shows them", async () => {
      const events = await attempt(1);
      push(events, bashRow("a1", 1), todoCall("a1", "Write the plan"), fullCaughtUpEvent(1, "a1"));
      expect(await waitUntil(caughtUp)).toBe(true);

      expect(bridgedNames("a1")).toEqual([["todo_write", "output-available"]]);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("Write the plan"));
    });

    it("a since reconnect keeps the records of older rows and lists a record sent twice once", async () => {
      const first = await attempt(1);
      push(
        first,
        bashRow("a1", 1),
        bashRow("a2", 2),
        todoCall("a1", "first"),
        todoCall("a2", "second"),
        fullCaughtUpEvent(2, "a2")
      );
      expect(await waitUntil(caughtUp)).toBe(true);

      const since = await attempt(2);
      // The live start of a2's call, buffered behind the replay, arrives after its replayed end.
      push(
        since,
        bashRow("a2", 2),
        todoCall("a2", "second"),
        todoCall("a2", "second", { replay: false, ended: false }),
        sinceCaughtUpEvent(2, "a2")
      );
      expect(await waitUntil(caughtUp)).toBe(true);

      expect(bridgedNames("a1")).toEqual([["todo_write", "output-available"]]);
      expect(bridgedNames("a2")).toEqual([["todo_write", "output-available"]]);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("second"));
    });

    // A streaming message is no history row, so its records apply after the replay's stream
    // events: a reload mid-turn keeps what the turn's bridged calls wrote, as flat mode does.
    it("a reload during a bash-only turn keeps what its bridged calls wrote, through stream-end", async () => {
      const bashInput = { command: "xum tool todo_write", description: "Plan" };
      const bashResult = { success: true, output: "ok", exitCode: 0, wall_duration_ms: 5 };
      const events = await attempt(1);
      push(
        events,
        streamStartEvent(workspaceId, "s1", { replay: true }),
        {
          type: "tool-call-start",
          workspaceId,
          messageId: "s1",
          toolCallId: "s1-bash",
          toolName: "bash",
          args: bashInput,
          tokens: 1,
          timestamp: 2,
          replay: true,
        },
        todoCall("s1", "bridged plan"),
        fullCaughtUpEvent(0, "none", { messageId: "s1", lastTimestamp: 3 })
      );
      expect(await waitUntil(caughtUp)).toBe(true);
      expect(bridgedNames("s1")).toEqual([["todo_write", "output-available"]]);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("bridged plan"));

      push(
        events,
        {
          type: "tool-call-end",
          workspaceId,
          messageId: "s1",
          toolCallId: "s1-bash",
          toolName: "bash",
          result: bashResult,
          timestamp: 4,
        },
        streamEndEvent(workspaceId, "s1", {
          parts: [
            {
              type: "dynamic-tool",
              toolCallId: "s1-bash",
              toolName: "bash",
              state: "output-available",
              input: bashInput,
              output: bashResult,
            },
          ],
        })
      );
      expect(
        await waitUntil(() => store.getWorkspaceState(workspaceId).canInterrupt === false)
      ).toBe(true);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("bridged plan"));
    });

    // An older page brings the records of its rows: its bash cards list their calls too, and
    // like any older page it changes no derived state.
    it("an older page's bash cards list their calls; the todo panel keeps the newer list", async () => {
      const events = await attempt(1);
      push(
        events,
        bashRow("a2", 2),
        todoCall("a2", "newer"),
        caughtUpEvent({
          replay: "full",
          hasOlderHistory: true,
          cursor: { history: { messageId: "a2", historySequence: 2 } },
        })
      );
      expect(await waitUntil(caughtUp)).toBe(true);
      const older = todoCall("a1", "older") as Extract<
        WorkspaceChatMessage,
        { type: "bridge-call" }
      >;
      mockHistoryLoadMore.mockResolvedValueOnce({
        messages: [bashRow("a1", 1)],
        bridgeCalls: [older.call],
        nextCursor: null,
        hasOlder: false,
      } as never);

      expect(await store.loadOlderHistory(workspaceId)).toBe("loaded");

      expect(bridgedNames("a1")).toEqual([["todo_write", "output-available"]]);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("newer"));
    });

    it("a live record after caught-up updates the card and the todo panel", async () => {
      const events = await attempt(1);
      push(events, bashRow("a1", 1), fullCaughtUpEvent(1, "a1"));
      expect(await waitUntil(caughtUp)).toBe(true);
      expect(bridgedNames("a1")).toEqual([]);

      push(events, todoCall("a1", "live", { replay: false }));
      expect(await waitUntil(() => bridgedNames("a1")?.length === 1)).toBe(true);
      expect(store.getAggregator(workspaceId)!.getCurrentTodos()).toEqual(todos("live"));
    });
  });
});

describe("areActivityGoalsEqual", () => {
  const goal: GoalSnapshot = {
    goalId: "00000000-0000-4000-8000-000000000001",
    status: "active",
    objective: "Ship it",
    budgetCents: 500,
    costCents: 10,
    turnsUsed: 1,
    turnCap: 5,
    startedAtMs: 1,
  };

  it("treats null and undefined as the same missing goal", () => {
    expect(areActivityGoalsEqual(null, undefined)).toBe(true);
    expect(areActivityGoalsEqual(undefined, undefined)).toBe(true);
    expect(areActivityGoalsEqual(null, goal)).toBe(false);
    expect(areActivityGoalsEqual(goal, undefined)).toBe(false);
  });

  it("detects a change in any compared goal field", () => {
    const changes: Array<Partial<GoalSnapshot>> = [
      { goalId: "00000000-0000-4000-8000-000000000002" },
      { status: "paused" },
      { objective: "Ship it later" },
      { budgetCents: null },
      { costCents: 11 },
      { turnsUsed: 2 },
      { turnCap: null },
      { pendingPersistence: true },
    ];
    for (const change of changes) {
      expect(areActivityGoalsEqual(goal, { ...goal, ...change })).toBe(false);
    }
  });

  it("ignores the goal fields it does not compare", () => {
    expect(
      areActivityGoalsEqual(goal, { ...goal, startedAtMs: 2, completionSummary: "done" })
    ).toBe(true);
  });
});

describe("resolveSidebarAgentStatus", () => {
  const display = { emoji: "D", message: "compacting" };
  const persisted = { emoji: "P", message: "summary" };
  const agent = { emoji: "A", message: "status_set" };
  const todos: TodoItem[] = [{ content: "write tests", status: "in_progress" }];
  const liveTodo = { emoji: "🔄", message: "write tests" };
  const activity = (overrides: Partial<WorkspaceActivitySnapshot>): WorkspaceActivitySnapshot => ({
    recency: 1,
    streaming: false,
    lastModel: null,
    lastThinkingLevel: null,
    ...overrides,
  });

  describe("an inactive workspace (activity snapshot is the source)", () => {
    const resolve = (snapshot: WorkspaceActivitySnapshot | undefined, todoItems = todos) =>
      resolveSidebarAgentStatus({
        useAggregatorState: false,
        activity: snapshot,
        todos: todoItems,
        aggregatorAgentStatus: agent,
      });

    it("shows the system display status over everything else", () => {
      expect(resolve(activity({ displayStatus: display, todoStatus: persisted }))).toEqual(display);
    });

    it("falls back to the persisted todo status, never to the aggregator's status", () => {
      expect(resolve(activity({ displayStatus: null, todoStatus: persisted }))).toEqual(persisted);
    });

    it("derives a status from the cached todos when none was persisted", () => {
      expect(resolve(activity({}))).toEqual(liveTodo);
      expect(resolve(undefined)).toEqual(liveTodo);
    });

    it("shows nothing for a todo list the backend reports as cleared", () => {
      expect(resolve(activity({ hasTodos: false }))).toBeUndefined();
    });
  });

  describe("an active, caught-up workspace (the aggregator is the source)", () => {
    const resolve = (
      snapshot: WorkspaceActivitySnapshot | undefined,
      todoItems: TodoItem[],
      aggregatorAgentStatus: typeof agent | undefined
    ) =>
      resolveSidebarAgentStatus({
        useAggregatorState: true,
        activity: snapshot,
        todos: todoItems,
        aggregatorAgentStatus,
      });

    it("ignores the display status and prefers the live todo status", () => {
      expect(
        resolve(activity({ displayStatus: display, todoStatus: persisted }), todos, agent)
      ).toEqual(liveTodo);
    });

    it("prefers the aggregator's status over the persisted todo status", () => {
      expect(resolve(activity({ todoStatus: persisted }), [], agent)).toEqual(agent);
    });

    it("falls back to the persisted todo status", () => {
      expect(resolve(activity({ todoStatus: persisted, hasTodos: false }), [], undefined)).toEqual(
        persisted
      );
      expect(resolve(undefined, [], undefined)).toBeUndefined();
    });
  });
});

describe("findLastContextUsage", () => {
  const usage = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 0,
    totalTokens: inputTokens,
  });
  const assistant = (id: string, metadata: NonNullable<MuxMessage["metadata"]>): MuxMessage =>
    createMuxMessage(id, "assistant", "reply", metadata);
  const boundary = (id: string, contextTokens?: number): MuxMessage =>
    assistant(id, {
      compactionBoundary: true,
      compacted: "user",
      compactionEpoch: 1,
      model: "anthropic:claude-opus-4-5",
      ...(contextTokens === undefined ? {} : { contextUsage: usage(contextTokens) }),
    });
  const identity = (model: string) => model;
  const inputTokens = (messages: MuxMessage[], currentModel?: string) =>
    findLastContextUsage(messages, currentModel, identity)?.input.tokens;

  it("reads the newest assistant message that has context usage", () => {
    const messages = [
      assistant("a1", { contextUsage: usage(10) }),
      assistant("a2", { contextUsage: usage(20) }),
      createMuxMessage("u1", "user", "next"),
      assistant("a3", {}),
    ];
    expect(inputTokens(messages)).toBe(20);
  });

  it("skips compaction summaries", () => {
    const messages = [
      assistant("a1", { contextUsage: usage(10) }),
      assistant("summary", { compacted: true, contextUsage: usage(99) }),
    ];
    expect(inputTokens(messages)).toBe(10);
  });

  it("does not read across a compaction boundary", () => {
    const messages = [assistant("old", { contextUsage: usage(500) }), boundary("b1")];
    expect(findLastContextUsage(messages, undefined, identity)).toBeUndefined();
  });

  it("uses the post-compaction estimate on the boundary itself", () => {
    const messages = [assistant("old", { contextUsage: usage(500) }), boundary("b1", 7)];
    expect(inputTokens(messages)).toBe(7);
  });

  it("prices with the resolved model and falls back to the current model", () => {
    const resolve = mock((model: string) => `resolved:${model}`);
    const result = findLastContextUsage(
      [assistant("a1", { contextUsage: usage(10) })],
      "openai:gpt-4o",
      resolve
    );
    expect(resolve).toHaveBeenCalledWith("openai:gpt-4o");
    expect(result?.model).toBe("openai:gpt-4o");
  });
});
