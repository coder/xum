import * as path from "path";
import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import assert from "node:assert";
import type { Config } from "@/node/config";
import type { SendMessageOptions } from "@/common/orpc/types";
import type { SendMessageError } from "@/common/types/errors";
import type { HistoryService } from "@/node/services/historyService";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { TaskService } from "@/node/services/taskService";
import { MessageQueue } from "@/node/services/messageQueue";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { MAX_TASK_RECOVERY_ATTEMPTS } from "@/node/services/taskStructuredOutput";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  createWorkspaceTurnMetadata,
  findWorkspaceInConfig,
  projectWorkspace,
  saveLocalParentWorkspace,
  saveWorkspaces,
  streamEnd,
  stubStableIds,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
  workspaceTurnRecord,
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
import { workspaceTurnManagerInternals } from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
  startWorkspaceTurnForTest,
} from "@/node/services/taskService.shared.testHarness";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";

// A creator delegates work either as a sub-agent (task kind "subagent") or as a turn in a
// workspace (task kind "workspace", a wst_ handle). How the delegated work ends must not depend on
// which of the two the creator picked: each table below runs the same endings on both paths and
// expects the same outcome.

/** The marker of the prompt that asks delegated work to finish (pinned by the sub-agent tests). */
const RECOVERY_PROMPT_MARKER = "Your stream ended without a final assistant response";

type DelegationPath = "sub-agent" | "workspace turn";
const DELEGATION_PATHS: readonly DelegationPath[] = ["sub-agent", "workspace turn"];

/** Delegated work whose stream a test ends. */
interface DelegatedWork {
  config: Config;
  taskService: TaskService;
  /** The workspace that delegated the work. */
  creatorWorkspaceId: string;
  /** The ID the creator awaits: the sub-agent's workspace ID, or the turn's wst_ handle. */
  taskId: string;
  /** The workspace the delegated work runs in. */
  workspaceId: string;
  /** Metadata a stream of this work carries (a turn's correlation, the agent it runs). */
  streamMetadata: Partial<StreamEndEvent["metadata"]>;
  /** The work's chat history, where each of its streams leaves its assistant message. */
  historyService: HistoryService;
  /** The host's sendMessage: every prompt Xum sends to a workspace. */
  sendMessage: ReturnType<typeof mock>;
  /** The status of the work's handle: the sub-agent's task status, or the turn handle's. */
  readStatus: () => Promise<string | undefined>;
  /** The status the handle has while the work is still asked to finish. */
  openStatus: string;
  /** Called as a stream of the work ends, before Xum handles that end. */
  onStreamEnd?: () => void;
}

/**
 * The live work a turn's target has, as WorkspaceService reports it: an accepted send leaves the
 * target a pending turn until that turn's stream ends. A turn handle that is waiting for a prompt
 * it sent reads live only while that pending turn exists (see isLiveWorkspaceTurn).
 */
function pendingTurnsOf(targetWorkspaceId: string) {
  let pending = false;
  return {
    sent: (workspaceId: string) => {
      if (workspaceId === targetWorkspaceId) pending = true;
    },
    hasPendingQueuedOrPreparingTurn: mock((workspaceId: string) =>
      workspaceId === targetWorkspaceId ? pending : false
    ),
    streamEnded: () => {
      pending = false;
    },
  };
}

/** One stream end of the work: its metadata defaults to the work's own (see endStream). */
interface Ending {
  messageId: string;
  finishReason?: StreamEndEvent["metadata"]["finishReason"];
  parts: StreamEndEvent["parts"];
  /** Replaces the work's stream metadata, e.g. with what a prompt's send carried. */
  metadata?: Partial<StreamEndEvent["metadata"]>;
}

/** Writes the stream's assistant message to the work's history; returns the stream's metadata. */
async function writeStreamMessage(
  work: DelegatedWork,
  ending: Ending
): Promise<StreamEndEvent["metadata"]> {
  const metadata: StreamEndEvent["metadata"] = {
    model: "openai:gpt-5.5-pro",
    ...(ending.metadata ?? work.streamMetadata),
    ...(ending.finishReason != null ? { finishReason: ending.finishReason } : {}),
  };
  // A stream writes its assistant message to the work's history before its stream end: what the
  // creator reads later may be rebuilt from there (history repair, stale recovery).
  const appended = await work.historyService.appendToHistory(
    work.workspaceId,
    createMuxMessage(
      ending.messageId,
      "assistant",
      "",
      metadata as MuxMessage["metadata"],
      ending.parts as MuxMessage["parts"]
    )
  );
  assert(appended.success, "the stream's assistant message must reach the history");
  return metadata;
}

async function endStream(work: DelegatedWork, ending: Ending): Promise<void> {
  const metadata = await writeStreamMessage(work, ending);
  work.onStreamEnd?.();
  await streamEnd(work.taskService, {
    type: "stream-end",
    workspaceId: work.workspaceId,
    messageId: ending.messageId,
    metadata,
    parts: ending.parts,
  });
  await flushTerminalAttentionDrains(work.taskService);
}

/**
 * The work's stream wrote its message, then the process stopped before it handled the stream's
 * end: after the restart no stream runs and this process holds no live turn, so the creator's
 * next read recovers the turn from history.
 */
async function restartAfterStreamMessage(work: DelegatedWork, ending: Ending): Promise<void> {
  await writeStreamMessage(work, ending);
  work.onStreamEnd?.();
  workspaceTurnManagerInternals(work.taskService).activeWorkspaceTurnHandleByWorkspaceId.clear();
}

/** The prompts sent to the work's workspace that contain `marker`. */
function promptsTo(work: DelegatedWork, marker: string): unknown[][] {
  return work.sendMessage.mock.calls.filter(
    (call: unknown[]) =>
      call[0] === work.workspaceId && typeof call[1] === "string" && call[1].includes(marker)
  );
}

/** The creator's view of the work: one non-blocking task_await, as the creator's tool runs it. */
async function creatorAwait(work: DelegatedWork): Promise<Record<string, unknown> | undefined> {
  const awaitTool = createTaskAwaitTool({
    ...createTestToolConfig(work.config.rootDir, {
      workspaceId: work.creatorWorkspaceId,
      sessionsDir: path.join(work.config.sessionsDir, work.creatorWorkspaceId),
    }),
    taskService: work.taskService,
    workspaceTurnManager: workspaceTurnManagerFor(work.taskService),
  });
  const awaited = (await awaitTool.execute!(
    { task_ids: [work.taskId], timeout_secs: 0 },
    mockToolCallOptions
  )) as { results: Array<Record<string, unknown>> };
  return awaited.results[0];
}

describe("delegated turn completion parity", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  /** A running explore sub-agent of a root workspace, with its Xum root under `root`. */
  async function startSubAgent(root = rootDir): Promise<DelegatedWork> {
    const config = await createTestConfig(root);
    const projectPath = path.join(root, "repo");
    const parentId = "parent-111";
    const childId = "child-222";
    await saveWorkspaces(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", parentId),
        projectWorkspace(projectPath, "child", childId, {
          name: "agent_explore_child",
          parentWorkspaceId: parentId,
          agentType: "explore",
          taskStatus: "running",
          taskModelString: "openai:gpt-5.5-pro",
        }),
      ],
      testTaskSettings(1, 3)
    );
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks();
    const { taskService, historyService } = createTaskServiceHarness(config, { workspaceService });
    return {
      config,
      taskService,
      creatorWorkspaceId: parentId,
      taskId: childId,
      workspaceId: childId,
      streamMetadata: { agentId: "explore" },
      historyService,
      sendMessage,
      readStatus: () => Promise.resolve(findWorkspaceInConfig(config, childId)?.taskStatus),
      openStatus: "awaiting_report",
    };
  }

  /**
   * A running exec turn in a new workspace of a root workspace, with its Xum root under `root`.
   * `beforeAdmission` runs inside each send, before the send's admission probe is read.
   */
  async function startTurn(
    root = rootDir,
    options: { beforeAdmission?: () => Promise<void> } = {}
  ): Promise<DelegatedWork> {
    // startWorkspaceTurnForTest's target.
    const pendingTurns = pendingTurnsOf("childworkspace");
    const sendMessage = mock(
      async (...args: unknown[]): Promise<Result<void, SendMessageError>> => {
        await options.beforeAdmission?.();
        // WorkspaceService refuses a send whose admission probe reads stale at any of its gates.
        const internal = args[3] as { admissionStale?: () => boolean } | undefined;
        if (internal?.admissionStale?.() === true) {
          return Err({ type: "unknown", raw: "The send's admission is stale." });
        }
        pendingTurns.sent(args[0] as string);
        return Ok(undefined);
      }
    );
    const { config, parentId, taskService, historyService, workspaceMocks, created } =
      await startWorkspaceTurnForTest(root, {
        sendMessage,
        hasPendingQueuedOrPreparingTurn: pendingTurns.hasPendingQueuedOrPreparingTurn,
      });
    // Only the turn's own prompt so far; what follows is the stream end's doing.
    workspaceMocks.sendMessage.mockClear();
    return {
      config,
      taskService,
      creatorWorkspaceId: parentId,
      taskId: created.taskId,
      workspaceId: created.workspaceId,
      streamMetadata: {
        agentId: "exec",
        muxMetadata: workspaceTurnMuxMetadata(parentId, created.taskId),
      },
      historyService,
      sendMessage: workspaceMocks.sendMessage,
      readStatus: async () =>
        (await workspaceTurnSnapshot(taskService, parentId, created.taskId))?.status,
      openStatus: "running",
      onStreamEnd: pendingTurns.streamEnded,
    };
  }

  const startDelegatedWork: Record<DelegationPath, (root?: string) => Promise<DelegatedWork>> = {
    "sub-agent": startSubAgent,
    "workspace turn": (root) => startTurn(root),
  };

  // Endings that are not a final response: the model stopped early, said nothing, or the provider
  // did not say how the stream ended (a missing finish reason is no proof of a clean stop).
  const UNFINISHED_ENDINGS: ReadonlyArray<Omit<Ending, "messageId"> & { ending: string }> = [
    {
      ending: "a length finish with text",
      finishReason: "length",
      parts: [{ type: "text", text: "Partial findings, cut off" }],
    },
    { ending: "a stop finish with no text parts", finishReason: "stop", parts: [] },
    {
      ending: "a stop finish with an empty text part",
      finishReason: "stop",
      parts: [{ type: "text", text: "" }],
    },
    {
      ending: "no finish reason, with text",
      finishReason: undefined,
      parts: [{ type: "text", text: "Halfway through the survey" }],
    },
  ];

  // For every ending of a delegated turn that is not a final response (a non-stop finish, no
  // final text, no finish reason), the delegated work is asked to finish on the same handle, as a
  // sub-agent is, and the handle is not settled yet.
  test.each(
    DELEGATION_PATHS.flatMap((delegation) =>
      UNFINISHED_ENDINGS.map((row) => ({ delegation, ...row }))
    )
  )("$delegation: $ending asks the work to finish on the same handle", async (row) => {
    const work = await startDelegatedWork[row.delegation]();

    await endStream(work, { messageId: "msg-unfinished", ...row });

    expect({
      askedToFinish: promptsTo(work, RECOVERY_PROMPT_MARKER).length > 0,
      status: await work.readStatus(),
    }).toEqual({ askedToFinish: true, status: work.openStatus });
  });

  // The sub-agent path's recovery budget (MAX_TASK_RECOVERY_ATTEMPTS prompts) bounds a turn too,
  // and work that uses it up fails as a sub-agent fails. The two paths are compared with each
  // other, so the turn must reproduce the sub-agent's status and error text, not a copy of them.
  test("work that never finishes uses up the same recovery budget and fails the same way on both paths", async () => {
    const outcomes: Array<{ prompts: number; status: unknown; error: unknown }> = [];
    for (const delegation of DELEGATION_PATHS) {
      const work = await startDelegatedWork[delegation](path.join(rootDir, delegation));
      // One ending more than the budget prompts for.
      for (let ending = 1; ending <= MAX_TASK_RECOVERY_ATTEMPTS + 1; ending++) {
        await endStream(work, {
          messageId: `msg-unfinished-${ending}`,
          finishReason: "stop",
          parts: [],
        });
      }
      const result = await creatorAwait(work);
      outcomes.push({
        prompts: promptsTo(work, RECOVERY_PROMPT_MARKER).length,
        status: result?.status,
        error: result?.error,
      });
    }
    const [subAgent, turn] = outcomes;
    expect(subAgent).toMatchObject({ prompts: MAX_TASK_RECOVERY_ATTEMPTS, status: "error" });
    expect(turn).toEqual(subAgent);
  });

  // Known limit, kept for its own change (followups.md): a stream that stops at a tool boundary
  // with no continuation left (finish reason "tool-calls" with a step-limit stop or a blocking
  // context budget) asks a sub-agent to finish but still fails a turn, with no prompt and no
  // budget charged. These rows pin both outcomes, so the change that brings a turn into recovery
  // turns its rows red on purpose instead of drifting.
  const TOOL_BOUNDARY_STOPS = [
    {
      stop: "a step-limit stop",
      stopCause: { kind: "step-limit" as const },
      turnError: "Workspace turn incomplete: step limit reached.",
    },
    {
      stop: "a blocking context-budget stop",
      stopCause: { kind: "context-budget" as const, decision: "block" as const },
      turnError: "Workspace turn incomplete: context budget block; no continuation remains.",
    },
  ];
  const TOOL_BOUNDARY_OUTCOME: Record<
    DelegationPath,
    (turnError: string) => { askedToFinish: boolean; status: string; error: unknown }
  > = {
    "sub-agent": () => ({ askedToFinish: true, status: "awaiting_report", error: undefined }),
    "workspace turn": (turnError) => ({ askedToFinish: false, status: "error", error: turnError }),
  };

  test.each(
    DELEGATION_PATHS.flatMap((delegation) =>
      TOOL_BOUNDARY_STOPS.map((row) => ({ delegation, ...row }))
    )
  )("$delegation: $stop keeps its current outcome", async (row) => {
    const work = await startDelegatedWork[row.delegation]();

    await endStream(work, {
      messageId: "msg-tool-boundary",
      finishReason: "tool-calls",
      parts: [],
      metadata: { ...work.streamMetadata, stopCause: row.stopCause },
    });

    expect({
      askedToFinish: promptsTo(work, RECOVERY_PROMPT_MARKER).length > 0,
      status: await work.readStatus(),
      error: (await creatorAwait(work))?.error,
    }).toEqual(TOOL_BOUNDARY_OUTCOME[row.delegation](row.turnError));
  });

  // The prompt continues the same delegated work: a turn's prompt carries the turn's correlation
  // (its wst_ handle and turn ID), so the stream it starts ends the same handle, and that stream's
  // final response is the work's report. The recovered stream carries only what the prompt's send
  // carried, so a prompt without the correlation would leave the handle unsettled.
  test.each(DELEGATION_PATHS.map((delegation) => ({ delegation })))(
    "$delegation: the final response after a recovery prompt is the work's report",
    async ({ delegation }) => {
      const work = await startDelegatedWork[delegation]();
      await endStream(work, {
        messageId: "msg-unfinished",
        finishReason: "length",
        parts: [{ type: "text", text: "Partial findings, cut off" }],
      });
      const prompt = promptsTo(work, RECOVERY_PROMPT_MARKER).at(-1);
      assert(prompt, "the work must be asked to finish");
      const sent = prompt[2] as Pick<StreamEndEvent["metadata"], "agentId" | "muxMetadata">;

      await endStream(work, {
        messageId: "msg-recovered",
        finishReason: "stop",
        parts: [{ type: "text", text: "Recovered final answer" }],
        metadata: {
          ...(sent.agentId != null ? { agentId: sent.agentId } : {}),
          ...(sent.muxMetadata != null ? { muxMetadata: sent.muxMetadata } : {}),
        },
      });

      const result = await creatorAwait(work);
      expect({ status: result?.status, reportMarkdown: result?.reportMarkdown }).toEqual({
        status: "completed",
        reportMarkdown: "Recovered final answer",
      });
    }
  );

  // Upgrade and downgrade (see WorkspaceTurnTaskHandleRecord.recoveryAttempts): a running turn's
  // handle file has no recoveryAttempts until its first recovery prompt, so a handle a build before
  // the field wrote is the same file, and this build asks its work to finish. Settlement removes the
  // field, so an older build, whose strict schema refuses an unknown field, reads every settled
  // handle; only a handle whose work is being asked to finish carries it.
  test("workspace turn: a handle file without recoveryAttempts is asked to finish, and settling removes the field", async () => {
    const work = await startTurn();
    const handleFile = path.join(
      work.config.sessionsDir,
      work.creatorWorkspaceId,
      "task-handles",
      `${work.taskId}.json`
    );
    const readHandleFile = async () =>
      JSON.parse(await fsPromises.readFile(handleFile, "utf-8")) as Record<string, unknown>;

    const beforePrompt = (await readHandleFile()).recoveryAttempts;
    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });
    const whilePrompted = (await readHandleFile()).recoveryAttempts;
    const prompt = promptsTo(work, RECOVERY_PROMPT_MARKER).at(-1);
    assert(prompt, "the work must be asked to finish");
    const sent = prompt[2] as Pick<StreamEndEvent["metadata"], "agentId" | "muxMetadata">;
    await endStream(work, {
      messageId: "msg-recovered",
      finishReason: "stop",
      parts: [{ type: "text", text: "Recovered final answer" }],
      metadata: {
        ...(sent.agentId != null ? { agentId: sent.agentId } : {}),
        ...(sent.muxMetadata != null ? { muxMetadata: sent.muxMetadata } : {}),
      },
    });
    const settled = await readHandleFile();

    expect({
      beforePrompt,
      whilePrompted,
      settledStatus: settled.status,
      settledRecoveryAttempts: settled.recoveryAttempts,
    }).toEqual({
      beforePrompt: undefined,
      whilePrompted: 1,
      settledStatus: "completed",
      settledRecoveryAttempts: undefined,
    });
  });

  // A turn read back from history follows the rules of a live stream end: an ending that is not a
  // final response proves no outcome there either. A stream end lost to a restart leaves the turn
  // to its history, so its unfinished ending settles the turn interrupted, never completed.
  test("workspace turn: an unfinished ending read back from history after a restart is no report", async () => {
    const work = await startTurn();
    await restartAfterStreamMessage(work, {
      messageId: "msg-unfinished",
      finishReason: "stop",
      parts: [],
    });

    const result = await creatorAwait(work);
    expect({ status: result?.status, reportMarkdown: result?.reportMarkdown }).toEqual({
      status: "interrupted",
      reportMarkdown: undefined,
    });
  });

  // The prompt continues its turn only while that turn is the target's next work: once other work
  // runs first, it loses the turn's correlation, so its reply cannot settle the turn after that
  // work changed the workspace. A continuation send is marked as one, and both WorkspaceService (at
  // the send) and the target's queue (when entries are reordered) strip a marked send only.
  test("workspace turn: a prompt to finish that the user's message overtakes no longer carries its turn", async () => {
    const work = await startTurn();
    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });
    const prompt = promptsTo(work, RECOVERY_PROMPT_MARKER).at(-1);
    assert(prompt, "the work must be asked to finish");
    const [, message, sendOptions, internal] = prompt as [
      string,
      string,
      SendMessageOptions,
      { workspaceTurnContinuation?: boolean } | undefined,
    ];

    // Queued as WorkspaceService queues the send, then the user's message is moved ahead of it.
    const queue = new MessageQueue();
    queue.add(message, sendOptions, {
      synthetic: true,
      agentInitiated: true,
      workspaceTurnContinuation: internal?.workspaceTurnContinuation,
    });
    queue.add("The user's own message", { model: sendOptions.model, agentId: "exec" });
    queue.setVisibleQueueDispatchMode("tool-end");
    const first = queue.dequeueNext();
    const second = queue.dequeueNext();

    const promptCorrelation: unknown = second.options?.muxMetadata;
    expect({ first: first.message, promptCorrelation }).toEqual({
      first: "The user's own message",
      promptCorrelation: undefined,
    });
  });

  // A hard Stop wins over a prompt to finish. A Stop that ends after the prompt was charged but
  // before the send is admitted refuses the prompt: no turn starts after the Stop, and the turn
  // stays interrupted.
  test("workspace turn: a Stop that ends before the prompt to finish is admitted refuses the prompt", async () => {
    const stop: { run?: () => Promise<void> } = {};
    const admitted: string[] = [];
    const work = await startTurn(rootDir, {
      beforeAdmission: async () => {
        const run = stop.run;
        stop.run = undefined;
        await run?.();
      },
    });
    stop.run = async () => {
      const stopped = await workspaceTurnManagerFor(work.taskService).interruptWorkspaceTurn(
        work.creatorWorkspaceId,
        work.taskId
      );
      assert(stopped.success, "the Stop must end the turn");
    };
    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });
    for (const call of promptsTo(work, RECOVERY_PROMPT_MARKER)) {
      const result = (await work.sendMessage.mock.results[work.sendMessage.mock.calls.indexOf(call)]
        ?.value) as Result<void, SendMessageError> | undefined;
      if (result?.success === true) admitted.push(call[1] as string);
    }

    expect({ admittedPrompts: admitted.length, status: await work.readStatus() }).toEqual({
      admittedPrompts: 0,
      status: "interrupted",
    });
  });

  // An explicit Stop settles the turn without the settlement path, and its record still drops
  // recoveryAttempts: an older build, whose strict schema refuses the field, reads a turn stopped
  // while it was asked to finish.
  test("workspace turn: a turn stopped while asked to finish has no recoveryAttempts on disk", async () => {
    const work = await startTurn();
    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });
    const stopped = await workspaceTurnManagerFor(work.taskService).interruptWorkspaceTurn(
      work.creatorWorkspaceId,
      work.taskId
    );
    assert(stopped.success, "the Stop must end the turn");

    const handleFile = path.join(
      work.config.sessionsDir,
      work.creatorWorkspaceId,
      "task-handles",
      `${work.taskId}.json`
    );
    const onDisk = JSON.parse(await fsPromises.readFile(handleFile, "utf-8")) as Record<
      string,
      unknown
    >;
    expect({ status: onDisk.status, recoveryAttempts: onDisk.recoveryAttempts }).toEqual({
      status: "interrupted",
      recoveryAttempts: undefined,
    });
  });

  // A turn launched with an explicit agent pins that agent's definition (its scope, source and
  // base chain), and its prompt to finish resolves the agent as strictly: a changed definition must
  // fail loudly, not widen to another definition or the exec fallback. The pin comes from the
  // turn's launch row in the target's history; without one the prompt still resolves strictly.
  const LAUNCH_PIN = {
    expectedScope: "project" as const,
    expectedSource: "/repo/.mux/agents",
    expectedChain: [
      { id: "restricted_reviewer", scope: "project" as const, source: "/repo/.mux/agents" },
      { id: "exec", scope: "built-in" as const, source: "built-in" },
    ],
  };
  test.each([
    { launchRow: "the turn's launch row pins its agent", expected: LAUNCH_PIN },
    { launchRow: "the turn's launch row is gone", expected: true as const },
  ])("workspace turn: when $launchRow, the prompt to finish keeps the pin", async (row) => {
    const work = await startTurn();
    if (row.expected !== true) {
      const appended = await work.historyService.appendToHistory(
        work.workspaceId,
        createMuxMessage("msg-launch", "user", "Review the change", {
          muxMetadata: work.streamMetadata.muxMetadata,
          retrySendOptions: {
            model: "openai:gpt-5.5-pro",
            agentId: "restricted_reviewer",
            strictAgentResolution: LAUNCH_PIN,
          },
        } as MuxMessage["metadata"])
      );
      assert(appended.success, "the launch row must reach the history");
    }

    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });

    const prompt = promptsTo(work, RECOVERY_PROMPT_MARKER).at(-1);
    assert(prompt, "the work must be asked to finish");
    expect((prompt[2] as SendMessageOptions).strictAgentResolution).toEqual(row.expected);
  });

  // The pin fails closed: a newer row of the turn (a peer message carries the correlation, and a
  // retry snapshot without a pin like every session user row) does not replace the launch row's
  // pin, and a launch pin that does not parse still resolves the agent strictly. A launch row that
  // pins nothing keeps sending no pin.
  type LaunchPin = SendMessageOptions["strictAgentResolution"];
  test.each([
    {
      rows: "a newer peer message follows the pinned launch row",
      launchPin: LAUNCH_PIN as unknown,
      peerMessage: "without a snapshot",
      expected: LAUNCH_PIN as LaunchPin,
    },
    {
      rows: "a newer peer message with its own retry snapshot follows the pinned launch row",
      launchPin: LAUNCH_PIN as unknown,
      peerMessage: "with a snapshot",
      expected: LAUNCH_PIN as LaunchPin,
    },
    {
      rows: "the launch row's pin is malformed",
      launchPin: { expectedScope: 42 } as unknown,
      peerMessage: "none",
      expected: true as LaunchPin,
    },
    {
      rows: "the launch row pins nothing",
      launchPin: undefined as unknown,
      peerMessage: "none",
      expected: undefined as LaunchPin,
    },
  ])("workspace turn: when $rows, the prompt to finish sends the launch pin", async (row) => {
    const work = await startTurn();
    const append = async (message: MuxMessage) => {
      const appended = await work.historyService.appendToHistory(work.workspaceId, message);
      assert(appended.success, "the turn's row must reach the history");
    };
    await append(
      createMuxMessage("msg-launch", "user", "Review the change", {
        muxMetadata: work.streamMetadata.muxMetadata,
        retrySendOptions: {
          model: "openai:gpt-5.5-pro",
          agentId: "restricted_reviewer",
          ...(row.launchPin !== undefined ? { strictAgentResolution: row.launchPin } : {}),
        },
      } as MuxMessage["metadata"])
    );
    if (row.peerMessage !== "none") {
      await append(
        createMuxMessage("msg-peer", "user", "A note from a peer", {
          muxMetadata: work.streamMetadata.muxMetadata,
          // A session user row's snapshot (pickStartupRetrySendOptions) never sets the pin.
          ...(row.peerMessage === "with a snapshot"
            ? { retrySendOptions: { model: "openai:gpt-5.5-pro", agentId: "restricted_reviewer" } }
            : {}),
        } as MuxMessage["metadata"])
      );
    }

    await endStream(work, { messageId: "msg-unfinished", finishReason: "stop", parts: [] });

    const prompt = promptsTo(work, RECOVERY_PROMPT_MARKER).at(-1);
    assert(prompt, "the work must be asked to finish");
    expect((prompt[2] as SendMessageOptions).strictAgentResolution).toEqual(row.expected);
  });

  // ---------------------------------------------------------------------------------------------
  // Plans

  const PLAN_TEXT = "# Proposed plan\n\nDo the tiny safe change.\n";
  const CUSTOM_PLAN_AGENT_ID = "custom_plan_runner";

  async function writeCustomPlanAgent(agentsRoot: string): Promise<void> {
    const agentsDir = path.join(agentsRoot, ".mux", "agents");
    await fsPromises.mkdir(agentsDir, { recursive: true });
    await fsPromises.writeFile(
      path.join(agentsDir, `${CUSTOM_PLAN_AGENT_ID}.md`),
      [
        "---",
        "name: Custom Plan Agent",
        "base: plan",
        "subagent:",
        "  runnable: true",
        "---",
        "Custom plan-like agent used by the delegated turn completion tests.",
        "",
      ].join("\n")
    );
  }

  /** Writes a plan file at `planPath`, removed again by the returned dispose. */
  async function writePlan(planPath: string, content: string) {
    await fsPromises.mkdir(path.dirname(planPath), { recursive: true });
    await fsPromises.writeFile(planPath, content, "utf-8");
    return { [Symbol.asyncDispose]: () => fsPromises.rm(planPath, { force: true }) };
  }

  /**
   * A stream end in which the agent's propose_plan succeeded and returned `planPath`. A plan agent
   * requires propose_plan, so its stream stops at the tool's result (a required-tool stop) with no
   * text after it.
   */
  function proposePlanEnding(planPath = "/tmp/test-plan.md"): Ending {
    return {
      messageId: "assistant-plan-output",
      finishReason: "tool-calls",
      parts: [
        {
          type: "dynamic-tool",
          toolCallId: "propose-plan-call-1",
          toolName: "propose_plan",
          state: "output-available",
          output: { success: true, planPath },
          input: { plan: "test plan" },
        },
      ],
    };
  }

  /** A running plan run: delegated work whose agent writes its plan to `planPath`. */
  type PlanRun = DelegatedWork & {
    /** The canonical plan path of the workspace the plan agent runs in. */
    planPath: string;
  };

  /** Ends a plan run's stream at a successful propose_plan (with the run's own metadata). */
  async function endAtProposePlan(run: PlanRun, planPath?: string): Promise<void> {
    const ending = proposePlanEnding(planPath);
    await endStream(run, {
      ...ending,
      metadata: { ...run.streamMetadata, stopCause: { kind: "required-tool" } },
    });
  }

  /** A running plan-like sub-agent (mirrors the handoffAndCleanup plan harness). */
  async function startPlanSubAgent(agentId: string): Promise<PlanRun> {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const projectName = "repo";
    const parentId = "parent-111";
    const childId = "child-plan-222";
    const childName = "agent_plan_child";
    const runtimeConfig = { type: "worktree" as const, srcBaseDir: config.srcDir };
    const parentWorkspacePath = path.join(projectPath, "parent");
    const childWorkspacePath = path.join(projectPath, "child-plan");
    if (agentId === CUSTOM_PLAN_AGENT_ID) await writeCustomPlanAgent(parentWorkspacePath);
    await saveWorkspaces(
      config,
      projectPath,
      [
        { path: parentWorkspacePath, id: parentId, name: "parent", runtimeConfig },
        {
          path: childWorkspacePath,
          id: childId,
          name: childName,
          parentWorkspaceId: parentId,
          agentId,
          agentType: agentId,
          taskStatus: "running",
          aiSettings: { model: "anthropic:claude-opus-4-6", thinkingLevel: "max" },
          taskModelString: "openai:gpt-4o-mini",
          runtimeConfig,
        },
      ],
      { taskSettings: { maxParallelAgentTasks: 3, maxTaskNestingDepth: 3 } }
    );
    const getInfo = mock(() => ({
      id: childId,
      name: childName,
      projectName,
      projectPath,
      runtimeConfig,
      namedWorkspacePath: childWorkspacePath,
    }));
    const { workspaceService, sendMessage } = createWorkspaceServiceMocks({ getInfo });
    const { aiService } = createAIServiceMocks(config);
    const { taskService, historyService } = createTaskServiceHarness(config, {
      workspaceService,
      aiService,
    });
    return {
      config,
      taskService,
      historyService,
      creatorWorkspaceId: parentId,
      taskId: childId,
      workspaceId: childId,
      streamMetadata: { model: "openai:gpt-4o-mini", agentId },
      sendMessage,
      readStatus: () => Promise.resolve(findWorkspaceInConfig(config, childId)?.taskStatus),
      openStatus: "awaiting_report",
      planPath: path.join(os.homedir(), ".xum", "plans", projectName, `${childName}.md`),
    };
  }

  /**
   * A running plan-like turn of a root workspace: in a new workspace, or (with `savedAgentId`) in
   * a workspace an earlier turn of the owner created, saved with that agent.
   */
  async function startPlanTurn(
    agentId: string,
    options: { savedAgentId?: string } = {}
  ): Promise<PlanRun> {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    // The target is a project-directory local workspace: its checkout is the project root, where
    // the custom agent's definition lives.
    if (agentId === CUSTOM_PLAN_AGENT_ID) await writeCustomPlanAgent(projectPath);
    const target = createWorkspaceTurnMetadata(projectPath);
    const addTarget = (savedAgentId?: string) =>
      config.editConfig((cfg) => {
        const project = cfg.projects.get(projectPath);
        assert(project, "test project must exist");
        project.workspaces.push({
          path: projectPath,
          id: target.id,
          name: target.name,
          title: target.title,
          createdAt: target.createdAt,
          runtimeConfig: target.runtimeConfig,
          ...(savedAgentId != null ? { agentId: savedAgentId } : {}),
        });
        return cfg;
      });
    const create = mock(async (): Promise<Result<{ metadata: WorkspaceMetadata }>> => {
      await addTarget();
      return Ok({ metadata: target });
    });
    if (options.savedAgentId != null) {
      await addTarget(options.savedAgentId);
      await new TaskHandleStore(config).upsertWorkspaceTurn(
        workspaceTurnRecord(parentId, target.id, "wst_made_target", "completed", {
          createdWorkspace: true,
        })
      );
    }
    const getInfo = mock((workspaceId: string) =>
      Promise.resolve(
        workspaceId === target.id ? { ...target, namedWorkspacePath: projectPath } : null
      )
    );
    const pendingTurns = pendingTurnsOf(target.id);
    const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
      pendingTurns.sent(args[0] as string);
      const [workspaceId, , options, internal] = args as [
        string,
        string,
        { agentId?: string; skipAiSettingsPersistence?: boolean } | undefined,
        { onAccepted?: () => Promise<void> | void } | undefined,
      ];
      // As a real send does, it saves its agent on the workspace unless told not to.
      if (options?.agentId != null && options.skipAiSettingsPersistence !== true) {
        await config.editConfig((cfg) => {
          const row = cfg.projects
            .get(projectPath)
            ?.workspaces.find((workspace) => workspace.id === workspaceId);
          if (row != null) row.agentId = options.agentId;
          return cfg;
        });
      }
      await internal?.onAccepted?.();
      return Ok(undefined);
    });
    const { workspaceService } = createWorkspaceServiceMocks({
      create,
      getInfo,
      sendMessage,
      hasPendingQueuedOrPreparingTurn: pendingTurns.hasPendingQueuedOrPreparingTurn,
    });
    const { taskService, historyService } = createTaskServiceHarness(config, { workspaceService });
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      agentId,
      prompt: "Plan a small change",
      title: "Plan turn",
      workspace:
        options.savedAgentId != null
          ? { mode: "existing", workspaceId: target.id }
          : { mode: "new" },
    });
    assert(created.success, `createWorkspaceTurn failed: ${JSON.stringify(created)}`);
    const record = await new TaskHandleStore(config).getWorkspaceTurn(
      parentId,
      created.data.taskId
    );
    assert(record, "the turn's handle record must exist");
    // Only the turn's own prompt so far; what follows is the stream end's doing.
    sendMessage.mockClear();
    return {
      config,
      taskService,
      creatorWorkspaceId: parentId,
      taskId: created.data.taskId,
      workspaceId: created.data.workspaceId,
      streamMetadata: {
        model: "openai:gpt-4o-mini",
        agentId,
        muxMetadata: workspaceTurnMuxMetadata(parentId, created.data.taskId, record.turnId),
      },
      historyService,
      sendMessage,
      readStatus: async () =>
        (await workspaceTurnSnapshot(taskService, parentId, created.data.taskId))?.status,
      openStatus: "running",
      onStreamEnd: pendingTurns.streamEnded,
      planPath: path.join(os.homedir(), ".xum", "plans", target.projectName, `${target.name}.md`),
    };
  }

  const startPlanRun: Record<DelegationPath, (agentId: string) => Promise<PlanRun>> = {
    "sub-agent": startPlanSubAgent,
    "workspace turn": startPlanTurn,
  };

  // A delegated plan turn that ends with a successful propose_plan reports its plan, as a plan
  // sub-agent does: the creator's result has the plan file's text as reportMarkdown and the title
  // "Proposed plan".
  test.each(
    DELEGATION_PATHS.flatMap((delegation) => [
      { delegation, agent: "plan", agentId: "plan" },
      { delegation, agent: "custom plan-like", agentId: CUSTOM_PLAN_AGENT_ID },
    ])
  )("$delegation: a $agent agent's propose_plan reports its plan to the creator", async (row) => {
    const run = await startPlanRun[row.delegation](row.agentId);
    await using _plan = await writePlan(run.planPath, PLAN_TEXT);

    await endAtProposePlan(run);

    const result = await creatorAwait(run);
    expect({
      status: result?.status,
      reportMarkdown: result?.reportMarkdown,
      title: result?.title,
    }).toEqual({ status: "completed", reportMarkdown: PLAN_TEXT, title: "Proposed plan" });
  });

  // A plan agent must call propose_plan, so its stream stops at the tool's result (finishReason
  // "tool-calls", a required-tool stop). That is its final ending, not an unfinished one: nothing
  // asks the work to go on, and the creator gets the plan.
  test.each(DELEGATION_PATHS.map((delegation) => ({ delegation })))(
    "$delegation: a plan stream that stops at propose_plan is a final ending",
    async ({ delegation }) => {
      const run = await startPlanRun[delegation]("plan");
      await using _plan = await writePlan(run.planPath, PLAN_TEXT);

      await endAtProposePlan(run);

      const result = await creatorAwait(run);
      expect({
        promptsToTheWork: run.sendMessage.mock.calls.filter(
          (call: unknown[]) => call[0] === run.workspaceId
        ).length,
        status: result?.status,
        reportMarkdown: result?.reportMarkdown,
      }).toEqual({ promptsToTheWork: 0, status: "completed", reportMarkdown: PLAN_TEXT });
    }
  );

  // The plan is the file at the work's canonical plan path, under its own plan home. The path
  // propose_plan returns is the model's to write, so a file elsewhere is never the plan: the
  // canonical file is reported, and without one the work is asked for its plan again.
  test.each(DELEGATION_PATHS.map((delegation) => ({ delegation })))(
    "$delegation: a propose_plan path outside the plan home reports the canonical plan",
    async ({ delegation }) => {
      const run = await startPlanRun[delegation]("plan");
      await using _plan = await writePlan(run.planPath, PLAN_TEXT);
      const outside = path.join(rootDir, "elsewhere", "plan.md");
      await using _outside = await writePlan(outside, "# Not the plan\n");

      await endAtProposePlan(run, outside);

      const result = await creatorAwait(run);
      expect({ status: result?.status, reportMarkdown: result?.reportMarkdown }).toEqual({
        status: "completed",
        reportMarkdown: PLAN_TEXT,
      });
    }
  );

  test.each(DELEGATION_PATHS.map((delegation) => ({ delegation })))(
    "$delegation: a propose_plan path outside the plan home, with no canonical plan, asks for the plan again",
    async ({ delegation }) => {
      const run = await startPlanRun[delegation]("plan");
      const outside = path.join(rootDir, "elsewhere", "plan.md");
      await using _outside = await writePlan(outside, "# Not the plan\n");

      await endAtProposePlan(run, outside);

      expect({
        askedForThePlanAgain: promptsTo(run, "propose_plan").length > 0,
        status: await run.readStatus(),
      }).toEqual({ askedForThePlanAgain: true, status: run.openStatus });
    }
  );

  // A plan run asked for its plan again reports the plan its next stream proposes. That stream
  // carries only what the prompt's send carried (the agent and, on a turn, the correlation), as a
  // production stream does, so the agent that decides the plan is the one the prompt resolved.
  test.each(DELEGATION_PATHS.map((delegation) => ({ delegation })))(
    "$delegation: a plan run asked for its plan again reports the plan its next stream proposes",
    async ({ delegation }) => {
      const run = await startPlanRun[delegation]("plan");
      // No plan file yet: this propose_plan is no report, and the work is asked again.
      await endAtProposePlan(run);
      const prompt = promptsTo(run, "propose_plan").at(-1);
      assert(prompt, "the work must be asked for its plan again");
      const sent = prompt[2] as Pick<StreamEndEvent["metadata"], "agentId" | "muxMetadata">;
      await using _plan = await writePlan(run.planPath, PLAN_TEXT);

      await endStream(run, {
        ...proposePlanEnding(),
        messageId: "assistant-plan-output-2",
        metadata: {
          stopCause: { kind: "required-tool" },
          ...(sent.agentId != null ? { agentId: sent.agentId } : {}),
          ...(sent.muxMetadata != null ? { muxMetadata: sent.muxMetadata } : {}),
        },
      });

      const result = await creatorAwait(run);
      expect({
        status: result?.status,
        reportMarkdown: result?.reportMarkdown,
        title: result?.title,
      }).toEqual({ status: "completed", reportMarkdown: PLAN_TEXT, title: "Proposed plan" });
    }
  );

  // The agent a turn ran is its stream's (metadata.agentId), not its target's saved one: a
  // per-turn agent override on an existing target is never saved on the target, whose row keeps
  // its own agent. A plan turn there still reports its plan.
  test("workspace turn: a plan turn on a target saved with another agent reports its plan", async () => {
    const run = await startPlanTurn("plan", { savedAgentId: "exec" });
    expect(findWorkspaceInConfig(run.config, run.workspaceId)?.agentId).toBe("exec");
    await using _plan = await writePlan(run.planPath, PLAN_TEXT);

    await endAtProposePlan(run);

    const result = await creatorAwait(run);
    expect({
      status: result?.status,
      reportMarkdown: result?.reportMarkdown,
      title: result?.title,
    }).toEqual({ status: "completed", reportMarkdown: PLAN_TEXT, title: "Proposed plan" });
  });
  // A plan turn read back from history reports its plan as a live stream end does.
  test("workspace turn: a plan turn's propose_plan read back from history after a restart reports its plan", async () => {
    const run = await startPlanRun["workspace turn"]("plan");
    await using _plan = await writePlan(run.planPath, PLAN_TEXT);
    await restartAfterStreamMessage(run, {
      ...proposePlanEnding(),
      metadata: { ...run.streamMetadata, stopCause: { kind: "required-tool" } },
    });

    const result = await creatorAwait(run);
    expect({
      status: result?.status,
      reportMarkdown: result?.reportMarkdown,
      title: result?.title,
    }).toEqual({ status: "completed", reportMarkdown: PLAN_TEXT, title: "Proposed plan" });
  });
});
