import * as path from "path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import type { SendMessageOptions } from "@/common/orpc/types";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import type { Config } from "@/node/config";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  projectWorkspace,
  saveWorkspacesWithCheckouts,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  flushTerminalAttentionDrains,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import type { TaskService } from "@/node/services/taskService";

// A one-shot send saves nothing for the workspace. The parent's resumes for the sub-agent work
// that turn started run on its selection, like a background job's wake (#8599).

const SAVED = { model: KNOWN_MODELS.OPUS.id, thinkingLevel: "high" } as const;
const ONE_SHOT = { model: KNOWN_MODELS.SONNET.id, thinkingLevel: "low" } as const;

const PARENT_ID = "parent-one-shot";
const CHILD_ID = "task-one-shot";
const GRANDCHILD_ID = "task-one-shot-grandchild";
const SENT_AT = Date.now() - 60_000;
/** When the one-shot turn spawned the child. */
const CHILD_CREATED_AT = SENT_AT + 1_000;

interface ParentFixture {
  config: Config;
  taskService: TaskService;
  sendMessage: ReturnType<typeof createWorkspaceServiceMocks>["sendMessage"];
  resumeStream: ReturnType<typeof createWorkspaceServiceMocks>["resumeStream"];
  appendRow: (row: MuxMessage) => Promise<void>;
}

function selectionOf(options: unknown): Pick<SendMessageOptions, "model" | "thinkingLevel"> {
  const { model, thinkingLevel } = options as SendMessageOptions;
  return { model, thinkingLevel };
}

/**
 * A user row the way a send records it (see pickStartupRetrySendOptions): `automatic` for a turn
 * Xum started (synthetic and agentInitiated), `oneShot` for a send that saved nothing.
 */
function sendRow(
  id: string,
  sentAtMs: number,
  selection: typeof SAVED | typeof ONE_SHOT,
  kind: {
    automatic?: boolean;
    oneShot?: boolean;
    agentId?: string;
    restrictions?: Pick<SendMessageOptions, "toolPolicy" | "strictAgentResolution">;
  }
): MuxMessage {
  return createMuxMessage(id, "user", id, {
    timestamp: sentAtMs,
    ...(kind.automatic === true ? { synthetic: true } : {}),
    retrySendOptions: {
      ...selection,
      agentId: kind.agentId ?? "exec",
      ...(kind.oneShot === true ? { skipAiSettingsPersistence: true } : {}),
      ...(kind.automatic === true ? { agentInitiated: true } : {}),
      ...kind.restrictions,
    },
  });
}

const CHILD_REPORT_PARTS = [
  {
    type: "dynamic-tool" as const,
    toolCallId: "agent-report-call-1",
    toolName: "agent_report",
    input: { reportMarkdown: "Done", title: "Result" },
    state: "output-available" as const,
    output: { success: true, report: { reportMarkdown: "Done", title: "Result" } },
  },
  { type: "text" as const, text: "Done" },
];

function childReports(taskService: TaskService, childId = CHILD_ID): Promise<void> {
  return streamEnd(taskService, {
    type: "stream-end",
    workspaceId: childId,
    messageId: `assistant-${childId}`,
    metadata: { model: ONE_SHOT.model, finishReason: "stop" },
    parts: CHILD_REPORT_PARTS,
  });
}

describe("a parent's resume for sub-agent work a one-shot turn started", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    mock.restore();
    await removeTaskServiceTestRoot(rootDir);
  });

  /**
   * A parent whose saved selection is SAVED and whose one-shot ONE_SHOT turn spawned a running
   * child (and, with `grandchildCreatedAtMs`, a grandchild under it).
   */
  async function createParent(
    options: {
      parentStreaming?: boolean;
      /** "reported": the child's work is over, so only `extraChildren` block the parent. */
      childStatus?: "running" | "reported";
      grandchildCreatedAtMs?: number;
      /** The agent the one-shot turn ran under. */
      oneShotAgentId?: string;
      /** Caller restrictions the one-shot turn ran under. */
      oneShotRestrictions?: Pick<SendMessageOptions, "toolPolicy" | "strictAgentResolution">;
      extraChildren?: Array<{ id: string; createdAtMs: number }>;
      workspaceServiceOverrides?: Parameters<typeof createWorkspaceServiceMocks>[0];
    } = {}
  ): Promise<ParentFixture> {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
    const task = (
      id: string,
      parentWorkspaceId: string,
      createdAtMs: number,
      taskStatus: "running" | "reported" = "running"
    ) =>
      projectWorkspace(projectPath, id, id, {
        name: `agent_explore_${id}`,
        parentWorkspaceId,
        agentType: "explore",
        taskStatus,
        createdAt: new Date(createdAtMs).toISOString(),
        taskModelString: ONE_SHOT.model,
        taskThinkingLevel: ONE_SHOT.thinkingLevel,
      });
    await saveWorkspacesWithCheckouts(
      config,
      projectPath,
      [
        projectWorkspace(projectPath, "parent", PARENT_ID, {
          agentId: "exec",
          aiSettingsByAgent: { exec: { ...SAVED } },
        }),
        task(CHILD_ID, PARENT_ID, CHILD_CREATED_AT, options.childStatus),
        ...(options.grandchildCreatedAtMs != null
          ? [task(GRANDCHILD_ID, CHILD_ID, options.grandchildCreatedAtMs)]
          : []),
        ...(options.extraChildren ?? []).map((child) =>
          task(child.id, PARENT_ID, child.createdAtMs)
        ),
      ],
      testTaskSettings()
    );
    const { aiService } = createAIServiceMocks(config, {
      isStreaming: mock(
        (workspaceId: string) => options.parentStreaming === true && workspaceId === PARENT_ID
      ),
    });
    const { workspaceService, sendMessage, resumeStream } = createWorkspaceServiceMocks(
      options.workspaceServiceOverrides
    );
    const { historyService, taskService } = createTaskServiceHarness(config, {
      aiService,
      workspaceService,
    });
    const appendRow = async (row: MuxMessage): Promise<void> => {
      expect((await historyService.appendToHistory(PARENT_ID, row)).success).toBe(true);
    };
    const oneShotAgentId = options.oneShotAgentId ?? "exec";
    await appendRow(
      sendRow("one-shot turn", SENT_AT, ONE_SHOT, {
        oneShot: true,
        agentId: oneShotAgentId,
        restrictions: options.oneShotRestrictions,
      })
    );
    await appendRow(
      createMuxMessage("one-shot reply", "assistant", "Started a sub-agent.", {
        timestamp: SENT_AT + 2_000,
        agentId: oneShotAgentId,
        model: ONE_SHOT.model,
      })
    );
    return { config, taskService, sendMessage, resumeStream, appendRow };
  }

  test("the child's final report resumes the parent on the one-shot selection", async () => {
    const parent = await createParent();

    await childReports(parent.taskService);
    await flushTerminalAttentionDrains(parent.taskService);

    expect(parent.resumeStream).toHaveBeenCalledTimes(1);
    const options = parent.resumeStream.mock.calls[0]?.[1] as SendMessageOptions;
    expect({ ...selectionOf(options), agentId: options.agentId }).toEqual({
      ...ONE_SHOT,
      agentId: "exec",
    });
  });

  test.each([
    // The user chose the workspace's selection since the child started.
    ["a send that saved its selection", "the saved selection", { automatic: false }, SAVED],
    // A wake or report from a path that keeps the saved selection saves nothing either.
    ["an automatic turn", "the one-shot selection", { automatic: true }, ONE_SHOT],
  ] as const)(
    "after %s since the child started, the report resumes on %s",
    async (_name, _on, kind, expected) => {
      const parent = await createParent();
      await parent.appendRow(sendRow("since", CHILD_CREATED_AT + 2_000, SAVED, kind));

      await childReports(parent.taskService);
      await flushTerminalAttentionDrains(parent.taskService);

      expect(parent.resumeStream).toHaveBeenCalledTimes(1);
      expect(selectionOf(parent.resumeStream.mock.calls[0]?.[1])).toEqual(expected);
    }
  );

  test("a child started by a wake send on the one-shot selection reports on it too", async () => {
    const laterChildId = "task-started-by-wake";
    const wokenAt = CHILD_CREATED_AT + 5_000;
    const parent = await createParent({
      childStatus: "reported",
      extraChildren: [{ id: laterChildId, createdAtMs: wokenAt + 1_000 }],
    });
    // An automatic turn on the saved selection ran first, so only the wake's mark keeps the
    // later child on the one-shot selection.
    await parent.appendRow(
      sendRow("automatic", CHILD_CREATED_AT + 2_000, SAVED, { automatic: true })
    );
    // The wake's row as sendMessage records it for a progress, message or busy-cut wake: automatic,
    // with the one-shot selection and mark.
    await parent.appendRow(sendRow("wake", wokenAt, ONE_SHOT, { automatic: true, oneShot: true }));

    await childReports(parent.taskService, laterChildId);
    await flushTerminalAttentionDrains(parent.taskService);

    expect(parent.resumeStream).toHaveBeenCalledTimes(1);
    expect(selectionOf(parent.resumeStream.mock.calls[0]?.[1])).toEqual(ONE_SHOT);
  });

  test("a child started by a prompt-free report resume reports on the one-shot selection", async () => {
    const laterChildId = "task-started-by-resume";
    const resumedAt = CHILD_CREATED_AT + 5_000;
    const parent = await createParent({
      childStatus: "reported",
      extraChildren: [{ id: laterChildId, createdAtMs: resumedAt + 1_000 }],
    });
    // A prompt-free resume writes no send row: the child's report row, then the resumed reply.
    await parent.appendRow(
      createMuxMessage("report", "user", "<mux_subagent_report>Done</mux_subagent_report>", {
        timestamp: resumedAt - 1_000,
        synthetic: true,
        uiVisible: true,
      })
    );
    await parent.appendRow(
      createMuxMessage("resumed reply", "assistant", "Starting another sub-agent.", {
        timestamp: resumedAt,
        agentId: "exec",
        model: ONE_SHOT.model,
      })
    );

    await childReports(parent.taskService, laterChildId);
    await flushTerminalAttentionDrains(parent.taskService);

    expect(parent.resumeStream).toHaveBeenCalledTimes(1);
    expect(selectionOf(parent.resumeStream.mock.calls[0]?.[1])).toEqual(ONE_SHOT);
  });

  test("a resume under another agent than the one-shot turn's runs on the saved selection", async () => {
    // Security: a restricted agent's one-shot turn spawned the child, then an automatic turn made
    // Exec the conversation's agent. The one-shot model must not run Exec's tools.
    const parent = await createParent({ oneShotAgentId: "explore" });
    const automaticAt = CHILD_CREATED_AT + 2_000;
    await parent.appendRow(sendRow("automatic", automaticAt, SAVED, { automatic: true }));
    await parent.appendRow(
      createMuxMessage("automatic reply", "assistant", "Done.", {
        timestamp: automaticAt + 500,
        agentId: "exec",
        model: SAVED.model,
      })
    );

    await childReports(parent.taskService);
    await flushTerminalAttentionDrains(parent.taskService);

    expect(parent.resumeStream).toHaveBeenCalledTimes(1);
    const options = parent.resumeStream.mock.calls[0]?.[1] as SendMessageOptions;
    expect({ ...selectionOf(options), agentId: options.agentId }).toEqual({
      ...SAVED,
      agentId: "exec",
    });
  });

  test.each<[string, Pick<SendMessageOptions, "toolPolicy" | "strictAgentResolution">]>([
    ["a caller tool policy", { toolPolicy: [{ regex_match: "^bash$", action: "disable" }] }],
    ["a strict agent pin", { strictAgentResolution: true }],
  ])(
    "a wake after a one-shot turn under %s runs on the saved selection",
    async (_name, restrictions) => {
      // Security: the progress wake carries no caller restrictions, so the turn's model must not run
      // without the ones that turn had.
      const parent = await createParent({ oneShotRestrictions: restrictions });

      await parent.taskService.reportAgentProgress(CHILD_ID, "progress-1", {
        reportMarkdown: "Found an issue.",
      });

      expect(parent.sendMessage).toHaveBeenCalledTimes(1);
      const options = parent.sendMessage.mock.calls[0]?.[2] as SendMessageOptions;
      expect(selectionOf(options)).toEqual(SAVED);
      expect(options.skipAiSettingsPersistence).toBeUndefined();
    }
  );

  test("a progress report wakes the parent on the one-shot selection and keeps its mark", async () => {
    const parent = await createParent();

    await parent.taskService.reportAgentProgress(CHILD_ID, "progress-1", {
      reportMarkdown: "Found an issue.",
      title: "Finding",
    });

    expect(parent.sendMessage).toHaveBeenCalledTimes(1);
    const options = parent.sendMessage.mock.calls[0]?.[2] as SendMessageOptions;
    expect(selectionOf(options)).toEqual(ONE_SHOT);
    // The wake's row records the mark, so a job that turn starts continues on the selection.
    expect(options.skipAiSettingsPersistence).toBe(true);
  });

  test("the parent's auto-resume to await a running child runs on the one-shot selection", async () => {
    const parent = await createParent();

    await streamEnd(parent.taskService, {
      type: "stream-end",
      workspaceId: PARENT_ID,
      messageId: "one-shot reply",
      metadata: { model: ONE_SHOT.model, agentId: "exec" },
      parts: [],
    });

    expect(parent.sendMessage).toHaveBeenCalledTimes(1);
    expect(selectionOf(parent.sendMessage.mock.calls[0]?.[2])).toEqual(ONE_SHOT);
  });

  test("the child's message to the parent wakes it on the one-shot selection", async () => {
    const parent = await createParent();

    const result = await parent.taskService.sendAgentTreeMessage(CHILD_ID, PARENT_ID, "Blocked.");

    expect(result.success).toBe(true);
    expect(selectionOf(parent.sendMessage.mock.calls[0]?.[2])).toEqual(ONE_SHOT);
  });

  test("a grandchild's message continues the work of the child the one-shot turn started", async () => {
    // An automatic turn without the mark ran after the child started and before the child
    // started the grandchild; the grandchild's work is still the one-shot turn's.
    const automaticAt = CHILD_CREATED_AT + 2_000;
    const parent = await createParent({ grandchildCreatedAtMs: automaticAt + 1_000 });
    await parent.appendRow(sendRow("automatic", automaticAt, SAVED, { automatic: true }));

    const result = await parent.taskService.sendAgentTreeMessage(
      GRANDCHILD_ID,
      PARENT_ID,
      "Blocked."
    );

    expect(result.success).toBe(true);
    expect(selectionOf(parent.sendMessage.mock.calls[0]?.[2])).toEqual(ONE_SHOT);
  });

  test("the child's family message wakes the parent on the one-shot selection", async () => {
    const parent = await createParent();

    const result = await parent.taskService.sendMessageToParentFromAgentTask(
      CHILD_ID,
      "Found a schema drift.",
      "tool-end"
    );

    expect(result.success).toBe(true);
    expect(selectionOf(parent.sendMessage.mock.calls[0]?.[2])).toEqual(ONE_SHOT);
  });

  test("a report that cuts the parent's busy turn queues its wake on the one-shot selection", async () => {
    const liveTurn = Symbol("live-turn");
    const parent = await createParent({
      parentStreaming: true,
      workspaceServiceOverrides: {
        getActiveTurnGeneration: mock(() => liveTurn),
        hasQueuedMessages: mock(() => true),
        promotedToolEndWouldLeadQueue: mock(() => true),
        // The parent never goes idle in this test; without this the busy drain would re-poll.
        waitForIdleAndNoQueuedMessages: mock(() => new Promise<void>(() => undefined)),
      },
    });

    await childReports(parent.taskService);
    await flushTerminalAttentionDrains(parent.taskService, { passes: 1 });

    expect(parent.sendMessage).toHaveBeenCalledTimes(1);
    expect(selectionOf(parent.sendMessage.mock.calls[0]?.[2])).toEqual(ONE_SHOT);
  });
});
