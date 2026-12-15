// A sub-agent can call ask_user_question without waiting (answerDelivery "message"), report a
// guess, and get the user's answer later as a chat message in its own workspace. That answer
// starts a turn whose reply can change the report the parent already has. The parent must get
// that reply as a late report from the same child, the way a bash-monitor wake's turn reaches it
// (taskService.lateWakeReports.test.ts); otherwise it keeps acting on the guess.
//
// The real host runs here (WorkspaceService, AgentSession, MessageQueue, TaskService): only the
// AI stream is a fake, and a stream's end carries the correlation the session gave that stream.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert";
import { EventEmitter } from "events";
import * as path from "path";

import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { silentLateTurnNote } from "@/common/utils/machineTurnPrompts";
import { parseSubagentReportEnvelope } from "@/common/utils/subagentReportEnvelope";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import type { HistoryService } from "@/node/services/historyService";
import type { TurnCompletion } from "@/node/services/streamManager";
import type { TaskService } from "@/node/services/taskService";
import {
  collectFullHistory,
  flushTerminalAttentionDrains,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTaskServiceStack,
  createTestProject,
  findWorkspaceInConfig,
  projectWorkspace,
  saveWorkspaces,
  streamEnd,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";
import type { StreamMessageOptions } from "@/node/services/turnRequestBuilder";
import type { WorkspaceService } from "@/node/services/workspaceService";
import { createRealHostWorkspaceService } from "@/node/services/workspaceService.testHarness";

const PARENT = "parent-question";
const CHILD = "child-question";
const model = "openai:gpt-5.2";
const QUESTION_CALL = "ask-color";
const GUESS_REPORT = "No answer yet, so I assumed RED: the RED build passes.";
const ANSWER = 'User answered: "Which color?"="BLUE"';
const ANSWERED_REPLY = "You chose BLUE, so I am switching from RED to BLUE: the BLUE build fails.";

/** A stream the fake started: the session's request and the correlation it gave the stream. */
interface FakeStream {
  workspaceId: string;
  messageId: string;
  muxMetadata: StreamMessageOptions["muxMetadata"];
  messages: MuxMessage[];
  completion: ReturnType<typeof Promise.withResolvers<TurnCompletion>>;
}

function textOf(message: MuxMessage): string {
  return message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

async function childReportsInParentHistory(historyService: HistoryService) {
  const history = await collectFullHistory(historyService, PARENT);
  return history.flatMap((message) => {
    if (message.role !== "user" || message.metadata?.synthetic !== true) return [];
    const report = parseSubagentReportEnvelope(textOf(message));
    return report?.taskId === CHILD ? [report] : [];
  });
}

/** A workspace whose turns run bash-only: its assistant rows say so, as a real turn writes them. */
async function markRanBashOnly(historyService: HistoryService, workspaceId: string) {
  const appended = await historyService.appendToHistory(
    workspaceId,
    createMuxMessage(`assistant-${workspaceId}-bash-only`, "assistant", "Started the work.", {
      timestamp: 1_000,
      toolMode: "bashOnly",
    })
  );
  assert(appended.success, "the bash-only row must persist");
}

describe("a user's answer to a reported sub-agent's question (real host)", () => {
  let fixture: Awaited<ReturnType<typeof createTestHistoryService>>;
  const hosts: WorkspaceService[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  beforeEach(async () => {
    fixture = await createTestHistoryService();
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await fixture.cleanup();
  });
  // A session left running would do history I/O under the deleted temp root (#5010).
  afterAll(() => {
    const leftovers = hosts.flatMap((host) => [
      ...(host as unknown as { sessions: Map<string, unknown> }).sessions.keys(),
    ]);
    expect(leftovers).toEqual([]);
  });

  async function setUp(options: { bashOnly?: true } = {}) {
    const { config, historyService } = fixture;
    const projectPath = await createTestProject(fixture.tempDir, "repo", { initGit: false });
    await saveWorkspaces(
      config,
      projectPath,
      [
        // Project-dir local runtimes execute in the project root; persist that path.
        {
          ...projectWorkspace(projectPath, "parent", PARENT, { runtimeConfig: { type: "local" } }),
          path: projectPath,
        },
        {
          ...projectWorkspace(projectPath, "child", CHILD, {
            runtimeConfig: { type: "local" },
            parentWorkspaceId: PARENT,
            agentId: "explore",
            agentType: "explore",
            taskStatus: "running",
            taskModelString: model,
            title: "Color Checker",
          }),
          path: projectPath,
        },
      ],
      testTaskSettings()
    );
    if (options.bashOnly === true) {
      await markRanBashOnly(historyService, PARENT);
      await markRanBashOnly(historyService, CHILD);
    }
    const aiEmitter = new EventEmitter();
    const streams: FakeStream[] = [];
    const streaming = new Set<string>();
    const host = createRealHostWorkspaceService({
      config,
      historyService,
      aiEmitter,
      backgroundProcessManager: new BackgroundProcessManager(
        path.join(config.rootDir, "question-background-processes")
      ),
      aiServiceOverrides: {
        isStreaming: (workspaceId: string) => streaming.has(workspaceId),
        streamMessage: mock((opts: StreamMessageOptions) => {
          const completion = Promise.withResolvers<TurnCompletion>();
          const messageId = `${opts.workspaceId}-assistant-${streams.length + 1}`;
          streams.push({
            workspaceId: opts.workspaceId,
            messageId,
            muxMetadata: opts.muxMetadata,
            messages: opts.messages,
            completion,
          });
          streaming.add(opts.workspaceId);
          aiEmitter.emit("stream-start", {
            type: "stream-start",
            workspaceId: opts.workspaceId,
            messageId,
            model,
            startTime: Date.now(),
          });
          return Promise.resolve(Ok({ messageId, completion: completion.promise }));
        }),
        stopStream: mock((workspaceId: string) => {
          streaming.delete(workspaceId);
          for (const stream of streams) {
            if (stream.workspaceId === workspaceId) {
              stream.completion.resolve({ status: "aborted", abortReason: "user" });
            }
          }
          return Promise.resolve(Ok(undefined));
        }),
      },
    });
    const workspaceService = host.service;
    hosts.push(workspaceService);
    const { taskService, workspaceTurnManager } = createTaskServiceStack(config, {
      historyService,
      aiService: host.aiService,
      aiEvents: aiEmitter,
      workspaceService: workspaceService as unknown as WorkspaceHost,
    });
    workspaceService.setAgentTaskIntegration(
      taskService as unknown as Parameters<WorkspaceService["setAgentTaskIntegration"]>[0]
    );
    cleanups.push(async () => {
      for (const stream of streams) {
        stream.completion.resolve({ status: "aborted", abortReason: "user" });
      }
      await host.dispose();
      await Promise.all(
        [
          ...(workspaceService as unknown as { sessions: Map<string, unknown> }).sessions.keys(),
        ].map((id) => workspaceService.disposeSession(id))
      );
    });

    /** Ends a workspace's stream the way StreamManager does: the event, then the completion. */
    async function endStream(
      stream: FakeStream | undefined,
      text: string,
      finishReason: "stop" | "tool-calls" = "stop"
    ) {
      assert(stream != null, "the stream must have started");
      const event = {
        type: "stream-end" as const,
        workspaceId: stream.workspaceId,
        messageId: stream.messageId,
        metadata: {
          model,
          finishReason,
          ...(stream.muxMetadata != null ? { muxMetadata: stream.muxMetadata } : {}),
        },
        parts: [{ type: "text" as const, text }],
      };
      streaming.delete(stream.workspaceId);
      await streamEnd(taskService, event);
      stream.completion.resolve({
        status: "completed",
        streamEnd: { ...event, messageId: undefined } as unknown as Extract<
          TurnCompletion,
          { status: "completed" }
        >["streamEnd"],
      });
      await settle(taskService);
    }

    /** The child's first turn reports its guess; the parent's wake for it ends too. */
    async function childReportsGuess(): Promise<string> {
      await endStream(
        {
          workspaceId: CHILD,
          messageId: "child-guess",
          muxMetadata: undefined,
          messages: [],
          completion: Promise.withResolvers<TurnCompletion>(),
        },
        GUESS_REPORT
      );
      const child = findWorkspaceInConfig(config, CHILD);
      expect(child?.taskStatus).toBe("reported");
      assert(child?.reportedAt != null, "the final report must stamp reportedAt");
      const reportWake = streamsOf(PARENT).at(-1);
      if (reportWake != null) await endStream(reportWake, "Noted the RED result.");
      return child.reportedAt;
    }

    /** The user answers the child's question in its card. */
    async function answerQuestion() {
      const sent = await workspaceService.sendMessage(CHILD, ANSWER, {
        model,
        agentId: "explore",
        sendId: "send-answer-blue",
        muxMetadata: {
          type: "normal",
          askUserQuestionAnswer: { toolCallId: QUESTION_CALL, answers: { "Which color?": "BLUE" } },
        },
      });
      expect(sent).toEqual(Ok(undefined));
      await settle(taskService);
    }

    const streamsOf = (workspaceId: string) =>
      streams.filter((stream) => stream.workspaceId === workspaceId);

    async function awaitChild() {
      const awaitTool = createTaskAwaitTool({
        ...createTestToolConfig(fixture.tempDir, { workspaceId: PARENT }),
        taskService,
        workspaceTurnManager,
      });
      return (await awaitTool.execute!(
        { task_ids: [CHILD], timeout_secs: 0 },
        mockToolCallOptions
      )) as { results: Array<Record<string, unknown>> };
    }

    return {
      config,
      historyService,
      taskService,
      workspaceService,
      streamsOf,
      endStream,
      childReportsGuess,
      answerQuestion,
      awaitChild,
    };
  }

  /** Lets the stream-end handlers, the deliveries and the terminal-attention drains run. */
  async function settle(taskService: TaskService) {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await flushTerminalAttentionDrains(taskService);
    }
  }

  /** The text of the newest user row in a stream's request: what woke the workspace. */
  function wakeText(stream: FakeStream | undefined): string {
    assert(stream != null, "the workspace must have been woken");
    const lastUser = stream.messages.findLast((message) => message.role === "user");
    assert(lastUser != null, "the wake's request must end with a user row");
    return textOf(lastUser);
  }

  test("the answered turn's reply reaches an idle parent as a late report, once", async () => {
    const s = await setUp();
    const reportedAt = await s.childReportsGuess();
    const parentStreamsBefore = s.streamsOf(PARENT).length;

    await s.answerQuestion();
    const answeredTurn = s.streamsOf(CHILD).at(-1);
    await s.endStream(answeredTurn, ANSWERED_REPLY);

    // A new report from the same child, marked late after the guess it replaces.
    const reports = await childReportsInParentHistory(s.historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([GUESS_REPORT, ANSWERED_REPLY]);
    expect(reports[0]).not.toHaveProperty("lateAfter");
    expect(reports[1]).toMatchObject({ status: "completed", lateAfter: reportedAt });
    // The parent had ended its turn: one wake, and it carries the reply.
    const wakes = s.streamsOf(PARENT).slice(parentStreamsBefore);
    expect(wakes).toHaveLength(1);
    expect(wakeText(wakes[0])).toContain(ANSWERED_REPLY);
    await s.endStream(wakes[0], "The child switched to BLUE.");

    // task_await returns the reply, not the guess, and awaiting again delivers nothing new.
    for (let i = 0; i < 2; i++) {
      const awaited = await s.awaitChild();
      expect(awaited.results).toHaveLength(1);
      expect(awaited.results[0]).toMatchObject({
        taskId: CHILD,
        status: "completed",
        reportMarkdown: ANSWERED_REPLY,
        lateAfter: reportedAt,
      });
    }
    await settle(s.taskService);
    expect(s.streamsOf(PARENT).slice(parentStreamsBefore)).toHaveLength(1);
    expect(
      (await childReportsInParentHistory(s.historyService)).map((report) => report.reportMarkdown)
    ).toEqual([GUESS_REPORT, ANSWERED_REPLY]);
  });

  test("a parent that streams when the answered turn ends gets the reply after its turn", async () => {
    const s = await setUp();
    const reportedAt = await s.childReportsGuess();
    // The parent is busy with other work when the answer comes in.
    const busy = await s.workspaceService.sendMessage(PARENT, "Keep going with the rest.", {
      model,
      agentId: "exec",
    });
    expect(busy).toEqual(Ok(undefined));
    const parentTurn = s.streamsOf(PARENT).at(-1);
    assert(parentTurn != null, "the parent's turn must stream");
    const parentStreamsBefore = s.streamsOf(PARENT).length;

    await s.answerQuestion();
    await s.endStream(s.streamsOf(CHILD).at(-1), ANSWERED_REPLY);
    expect(s.streamsOf(PARENT)).toHaveLength(parentStreamsBefore);

    await s.endStream(parentTurn, "Done with the rest.");
    const reports = await childReportsInParentHistory(s.historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([GUESS_REPORT, ANSWERED_REPLY]);
    expect(reports[1]).toMatchObject({ lateAfter: reportedAt });
    const wakes = s.streamsOf(PARENT).slice(parentStreamsBefore);
    expect(wakes).toHaveLength(1);
    expect(wakeText(wakes[0])).toContain(ANSWERED_REPLY);
  });

  // A bash-only parent learns results from its `xum tool` calls, so a late turn reaches it as a
  // monitor wake's late turn does: the child is told to send news, and its end wakes nothing.
  test("a bash-only parent gets the answered turn the way it gets a monitor wake's late turn", async () => {
    const s = await setUp({ bashOnly: true });
    await s.childReportsGuess();
    const parentStreamsBefore = s.streamsOf(PARENT).length;

    await s.answerQuestion();
    const answeredTurn = s.streamsOf(CHILD).at(-1);
    expect(wakeText(answeredTurn)).toContain(ANSWER);
    expect(wakeText(answeredTurn)).toContain(silentLateTurnNote(true));
    await s.endStream(answeredTurn, ANSWERED_REPLY);

    const reports = await childReportsInParentHistory(s.historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([GUESS_REPORT]);
    expect(s.streamsOf(PARENT)).toHaveLength(parentStreamsBefore);
  });

  // The running child's own turn takes the answer, so its report already includes it.
  test("an answer to a child that is still running is no late report", async () => {
    const s = await setUp();
    const started = await s.workspaceService.sendMessage(CHILD, "Check the build colors.", {
      model,
      agentId: "explore",
    });
    expect(started).toEqual(Ok(undefined));
    const childTurn = s.streamsOf(CHILD).at(-1);
    assert(childTurn != null, "the child's turn must stream");

    await s.answerQuestion();
    expect(s.streamsOf(CHILD)).toEqual([childTurn]);
    expect(findWorkspaceInConfig(s.config, CHILD)?.taskExecutionId).toBeUndefined();
    await s.endStream(childTurn, "Asked the user which color.", "tool-calls");
    const answeredStep = s.streamsOf(CHILD).at(-1);
    expect(answeredStep).not.toBe(childTurn);
    expect(wakeText(answeredStep)).toContain(ANSWER);
    await s.endStream(answeredStep, ANSWERED_REPLY);

    const reports = await childReportsInParentHistory(s.historyService);
    expect(reports.map((report) => report.reportMarkdown)).toEqual([ANSWERED_REPLY]);
    expect(reports[0]).not.toHaveProperty("lateAfter");
  });
});
