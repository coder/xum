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
import { parseAskUserQuestionAnswerMetadata } from "@/common/utils/tools/askUserQuestionSummary";
import { BackgroundProcessManager } from "@/node/services/backgroundProcessManager";
import type { HistoryService } from "@/node/services/historyService";
import type { TurnCompletion } from "@/node/services/streamManager";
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
const GUESS_REPORT = "No answer yet, so I assumed RED: the RED build passes.";
const ANSWER = 'User answered: "Which color?"="BLUE"';
const ANSWERED_REPLY = "You chose BLUE, so I am switching from RED to BLUE: the BLUE build fails.";
// The real host's sends, drains and reactivations take many turns of the event loop on a busy
// machine; a condition this test waits for gets this long.
const WAIT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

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

/** The text of the newest user row in a stream's request: what started that turn. */
function promptOf(stream: FakeStream | undefined): string {
  assert(stream != null, "the turn must have started");
  const lastUser = stream.messages.findLast((message) => message.role === "user");
  assert(lastUser != null, "the turn's request must end with a user row");
  return textOf(lastUser);
}

/** Whether a turn's request holds a row with `text`: what that turn read. */
function requestHolds(stream: FakeStream | undefined, text: string): boolean {
  assert(stream != null, "the turn must have started");
  return stream.messages.some((message) => textOf(message).includes(text));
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

async function yieldMacrotasks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 1));
}

/** Waits until `condition` holds or WAIT_MS passed; returns whether it holds. */
async function eventually(condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return condition();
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
    // The parent's turns end as soon as they start (its wakes are what this test reads), unless
    // the test holds the parent busy with a turn of its own.
    let holdParentTurns = false;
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
          if (opts.workspaceId === PARENT && !holdParentTurns) {
            completion.resolve({ status: "aborted", abortReason: "user" });
            return Promise.resolve(Ok({ messageId, completion: completion.promise }));
          }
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

    const streamsOf = (workspaceId: string) =>
      streams.filter((stream) => stream.workspaceId === workspaceId);

    /**
     * Lets the deliveries and terminal-attention drains run. Only while no turn streams: a drain
     * that finds its owner busy waits for it to go idle.
     */
    async function settle() {
      assert(streaming.size === 0, "settle only once every turn ended");
      await yieldMacrotasks(5);
      await flushTerminalAttentionDrains(taskService);
    }

    /** Ends a stream the way StreamManager does: the event, then the completion. */
    async function endStream(
      stream: FakeStream | undefined,
      text: string,
      finishReason: "stop" | "tool-calls" = "stop"
    ) {
      assert(stream != null, "the turn must have started");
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
      await yieldMacrotasks(5);
    }

    /** The child's first turn reports its guess, and the parent's turns end. */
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
      await settle();
      const child = findWorkspaceInConfig(config, CHILD);
      expect(child?.taskStatus).toBe("reported");
      assert(child?.reportedAt != null, "the final report must stamp reportedAt");
      return child.reportedAt;
    }

    /** Sends as the user and waits for the turn it starts in `workspaceId`; returns that turn. */
    async function sendAsUser(
      workspaceId: string,
      message: string,
      options: Parameters<WorkspaceService["sendMessage"]>[2]
    ): Promise<FakeStream | undefined> {
      const before = streamsOf(workspaceId).length;
      expect(await workspaceService.sendMessage(workspaceId, message, options)).toEqual(
        Ok(undefined)
      );
      await eventually(() => streamsOf(workspaceId).length > before);
      return streamsOf(workspaceId)[before];
    }

    /** The user answers the child's question in its card (useNonBlockingQuestionAnswers). */
    function answerQuestion() {
      return workspaceService.sendMessage(CHILD, ANSWER, {
        model,
        agentId: "explore",
        sendId: "send-answer-blue",
        muxMetadata: {
          type: "normal",
          askUserQuestionAnswer: { toolCallId: "ask-color", answers: { "Which color?": "BLUE" } },
        },
      });
    }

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
      streamsOf,
      settle,
      endStream,
      childReportsGuess,
      sendAsUser,
      answerQuestion,
      awaitChild,
      holdParentTurns: (hold: boolean) => {
        holdParentTurns = hold;
      },
    };
  }

  /** The child's turn that the user's answer starts, once the answer was accepted. */
  async function answeredTurn(s: Awaited<ReturnType<typeof setUp>>) {
    const before = s.streamsOf(CHILD).length;
    expect(await s.answerQuestion()).toEqual(Ok(undefined));
    await eventually(() => s.streamsOf(CHILD).length > before);
    const turn = s.streamsOf(CHILD)[before];
    expect(promptOf(turn)).toContain(ANSWER);
    return turn;
  }

  test(
    "the answered turn's reply reaches an idle parent as a late report, once",
    async () => {
      const s = await setUp();
      const reportedAt = await s.childReportsGuess();
      const parentTurnsBefore = s.streamsOf(PARENT).length;

      await s.endStream(await answeredTurn(s), ANSWERED_REPLY);
      await s.settle();

      // A new report from the same child, marked late after the guess it replaces.
      const reports = await childReportsInParentHistory(s.historyService);
      expect(reports.map((report) => report.reportMarkdown)).toEqual([
        GUESS_REPORT,
        ANSWERED_REPLY,
      ]);
      expect(reports[0]).not.toHaveProperty("lateAfter");
      expect(reports[1]).toMatchObject({ status: "completed", lateAfter: reportedAt });
      // The parent had ended its turn: one wake, and it reads the reply.
      const wakes = s.streamsOf(PARENT).slice(parentTurnsBefore);
      expect(wakes).toHaveLength(1);
      expect(requestHolds(wakes[0], ANSWERED_REPLY)).toBe(true);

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
      await s.settle();
      expect(s.streamsOf(PARENT).slice(parentTurnsBefore)).toHaveLength(1);
      // The answer row still closes the question card in the child's chat.
      const answerRow = (await collectFullHistory(s.historyService, CHILD)).find(
        (message) => message.role === "user" && textOf(message) === ANSWER
      );
      expect(parseAskUserQuestionAnswerMetadata(answerRow?.metadata?.muxMetadata)).toEqual([
        { toolCallId: "ask-color", answers: { "Which color?": "BLUE" } },
      ]);
      expect(
        (await childReportsInParentHistory(s.historyService)).map((report) => report.reportMarkdown)
      ).toEqual([GUESS_REPORT, ANSWERED_REPLY]);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a parent that streams when the answered turn ends gets the reply once its turn ends",
    async () => {
      const s = await setUp();
      const reportedAt = await s.childReportsGuess();
      // The parent is busy with other work when the answer comes in.
      s.holdParentTurns(true);
      const parentTurn = await s.sendAsUser(PARENT, "Keep going with the rest.", {
        model,
        agentId: "exec",
      });
      const parentTurnsBefore = s.streamsOf(PARENT).length;

      await s.endStream(await answeredTurn(s), ANSWERED_REPLY);
      await yieldMacrotasks(20);
      expect(s.streamsOf(PARENT)).toHaveLength(parentTurnsBefore);

      await s.endStream(parentTurn, "Done with the rest.");
      await eventually(() => s.streamsOf(PARENT).length > parentTurnsBefore);
      expect(s.streamsOf(PARENT).length).toBeGreaterThan(parentTurnsBefore);
      const wake = s.streamsOf(PARENT)[parentTurnsBefore];
      expect(requestHolds(wake, ANSWERED_REPLY)).toBe(true);
      // A busy owner's wake can repeat (an ordinary report's does too, on the base code), so
      // later wakes end at once; the reply still reaches the parent's history once.
      s.holdParentTurns(false);
      await s.endStream(wake, "The child switched to BLUE.");
      await s.settle();

      const reports = await childReportsInParentHistory(s.historyService);
      expect(reports.map((report) => report.reportMarkdown)).toEqual([
        GUESS_REPORT,
        ANSWERED_REPLY,
      ]);
      expect(reports[1]).toMatchObject({ lateAfter: reportedAt });
    },
    TEST_TIMEOUT_MS
  );

  // A bash-only parent learns results from its `xum tool` calls, so a late turn reaches it as a
  // monitor wake's late turn does: the child is told to send news, and its end wakes nothing.
  test(
    "a bash-only parent gets the answered turn the way it gets a monitor wake's late turn",
    async () => {
      const s = await setUp({ bashOnly: true });
      await s.childReportsGuess();
      const parentTurnsBefore = s.streamsOf(PARENT).length;

      const turn = await answeredTurn(s);
      expect(promptOf(turn)).toContain(silentLateTurnNote(true));
      await s.endStream(turn, ANSWERED_REPLY);
      await s.settle();

      const reports = await childReportsInParentHistory(s.historyService);
      expect(reports.map((report) => report.reportMarkdown)).toEqual([GUESS_REPORT]);
      expect(s.streamsOf(PARENT)).toHaveLength(parentTurnsBefore);
    },
    TEST_TIMEOUT_MS
  );

  // The running child's own turn takes the answer, so its report already includes it.
  test(
    "an answer to a child that is still running is no late report",
    async () => {
      const s = await setUp();
      const childTurn = await s.sendAsUser(CHILD, "Check the build colors.", {
        model,
        agentId: "explore",
      });

      expect(await s.answerQuestion()).toEqual(Ok({ queued: true }));
      expect(s.streamsOf(CHILD)).toEqual([childTurn!]);
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskExecutionId).toBeUndefined();
      await s.endStream(childTurn, "Asked the user which color.", "tool-calls");
      await eventually(() => s.streamsOf(CHILD).length > 1);
      const answeredStep = s.streamsOf(CHILD)[1];
      expect(promptOf(answeredStep)).toContain(ANSWER);
      await s.endStream(answeredStep, ANSWERED_REPLY);
      await s.settle();

      const reports = await childReportsInParentHistory(s.historyService);
      expect(reports.map((report) => report.reportMarkdown)).toEqual([ANSWERED_REPLY]);
      expect(reports[0]).not.toHaveProperty("lateAfter");
    },
    TEST_TIMEOUT_MS
  );

  // The card resends an unconfirmed answer under the same send id (useNonBlockingAnswerSender).
  test(
    "a resent answer that history already holds starts no second late turn",
    async () => {
      const s = await setUp();
      await s.childReportsGuess();
      await s.endStream(await answeredTurn(s), ANSWERED_REPLY);
      await s.settle();
      const childTurns = s.streamsOf(CHILD).length;
      const parentTurns = s.streamsOf(PARENT).length;
      const continuation = findWorkspaceInConfig(s.config, CHILD)?.taskExecutionId;

      expect(await s.answerQuestion()).toEqual(Ok(undefined));
      await s.settle();

      expect(s.streamsOf(CHILD)).toHaveLength(childTurns);
      expect(s.streamsOf(PARENT)).toHaveLength(parentTurns);
      expect(findWorkspaceInConfig(s.config, CHILD)?.taskExecutionId).toBe(continuation);
      const awaited = await s.awaitChild();
      expect(awaited.results[0]).toMatchObject({
        status: "completed",
        reportMarkdown: ANSWERED_REPLY,
      });
    },
    TEST_TIMEOUT_MS
  );
});
