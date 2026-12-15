/* eslint-disable @typescript-eslint/await-thenable */
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { createMuxMessage } from "@/common/types/message";
import { Err, Ok, type Result } from "@/common/types/result";
import * as boundedJsonSchemaCheck from "@/node/services/jsonSchemaCheck/boundedJsonSchemaCheck";
import { inThreadJsonSchemaChecker } from "@/node/services/jsonSchemaCheck/jsonSchemaCheckTasks";
import { log } from "@/node/services/log";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { createTaskServiceHarness } from "@/node/services/taskService.shared.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
  streamEnd,
  stubStableIds,
  workspaceTurnManagerFor,
  workspaceTurnMuxMetadata,
} from "@/node/services/taskService.testHarness";
import { ForegroundWaitBackgroundedError } from "@/node/services/taskWaiters";
import { WorkflowRunBackgroundedError, WorkflowRunner } from "./WorkflowRunner";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { createWorkflowStepTurnHost, type WorkflowStepTurnManager } from "./WorkflowStepTurns";
import { WorkflowTaskServiceAdapter } from "./WorkflowTaskServiceAdapter";

const RUN_ID = "wfr_unchecked";
const CAUSE = "no thread is free";
const WORKER_COULD_NOT_START = `the schema-check worker could not start (${CAUSE})`;
const SOURCE = `export default function workflow({ agent }) {
  const answer = agent("Answer", {
    id: "answer",
    schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    },
  });
  return { reportMarkdown: "Answer: " + JSON.stringify(answer) };
}
`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A step on a turn whose report no schema-check worker could check fails with the worker's cause,
// as #8698 fails a sub-agent's: it is neither retried as missing output nor replaced.
describe("a workflow step on a turn whose output no worker could check", () => {
  let rootDir: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-step-turn-unchecked-"));
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /**
   * The production TaskService and turn manager, whose schema checks go to a worker that cannot
   * start; the run's own checks (its step's schema) run in-thread. The first wait for the step's
   * turn backgrounds the run when `backgroundFirstWait` is set, as a queued message does.
   */
  async function setUp(options: { backgroundFirstWait: boolean }) {
    const unstartable = new boundedJsonSchemaCheck.BoundedJsonSchemaChecker({
      startWorker: () => {
        throw new Error(CAUSE);
      },
    });
    const checker = spyOn(boundedJsonSchemaCheck, "jsonSchemaChecker").mockReturnValue(unstartable);
    const logged = spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(async () => {
      checker.mockRestore();
      logged.mockRestore();
      await unstartable.dispose();
    });

    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const workspaceMocks = createWorkspaceServiceMocks({
      create: makeWorkspaceTurnCreateMock(config, projectPath),
      sendMessage: mock((): Promise<Result<void>> => Promise.resolve(Ok(undefined))),
    });
    const { taskService, historyService } = createTaskServiceHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: workspaceMocks.workspaceService,
    });
    const manager = workspaceTurnManagerFor(taskService);
    const created: string[] = [];
    const waiting = deferred();
    let waits = 0;
    const turns: WorkflowStepTurnManager = {
      // A second turn would be a retry or a replacement of the step.
      createWorkspaceTurnWhenSlotFree: async (args) => {
        created.push(args.title);
        return created.length > 1
          ? Err("the step's turn was created a second time")
          : await manager.createWorkspaceTurnWhenSlotFree(args);
      },
      waitForWorkspaceTurn: async (handleId, waitOptions) => {
        waits += 1;
        if (options.backgroundFirstWait && waits === 1) {
          waiting.resolve();
          throw new ForegroundWaitBackgroundedError();
        }
        const waited = manager.waitForWorkspaceTurn(handleId, waitOptions);
        waiting.resolve();
        return await waited;
      },
      waitForWorkspaceTurnCreation: (...args) => manager.waitForWorkspaceTurnCreation(...args),
      getWorkspaceTurnSnapshot: (...args) => manager.getWorkspaceTurnSnapshot(...args),
      interruptWorkspaceTurn: (...args) => manager.interruptWorkspaceTurn(...args),
      tombstoneWorkspaceTurn: (...args) => manager.tombstoneWorkspaceTurn(...args),
      listWorkspaceTurnTasks: (...args) => manager.listWorkspaceTurnTasks(...args),
      resolveWorkspaceTurnPatchKey: (...args) => manager.resolveWorkspaceTurnPatchKey(...args),
    };
    spyOn(taskService, "workflowStepTurnHost").mockReturnValue(
      createWorkflowStepTurnHost({
        turns,
        config,
        stepsRunOnTurns: () => true,
        stopTargetDescendants: () => Promise.resolve(),
      })
    );

    const store = new WorkflowRunStore({ sessionDir: path.join(config.sessionsDir, parentId) });
    await store.createRun({
      id: RUN_ID,
      workspaceId: parentId,
      workflow: { name: "unchecked", description: "One step", scope: "built-in", executable: true },
      source: SOURCE,
      args: {},
      now: "2026-12-15T00:00:00.000Z",
    });
    const run = () =>
      new WorkflowRunner({
        runStore: store,
        runtimeFactory: new QuickJSRuntimeFactory(),
        taskAdapter: new WorkflowTaskServiceAdapter({
          taskService,
          parentWorkspaceId: parentId,
          workflowRunId: RUN_ID,
          defaultAgentId: "exec",
        }),
        runnerId: "runner-a",
        jsonSchemaChecker: inThreadJsonSchemaChecker,
      }).run(RUN_ID);

    /** The step's agent reports a conforming answer and ends its turn. */
    const endStepTurn = async () => {
      const muxMetadata = workspaceTurnMuxMetadata(parentId);
      const metadata = {
        model: "anthropic:claude-opus-4-6",
        agentId: "exec",
        finishReason: "stop" as const,
        muxMetadata,
      };
      const parts = [
        {
          type: "dynamic-tool" as const,
          toolCallId: "call_report",
          toolName: "agent_report",
          input: { answer: "42" },
          state: "output-available" as const,
          output: { success: true },
        },
        { type: "text" as const, text: "Done" },
      ];
      for (const row of [
        createMuxMessage("msg_prompt", "user", "Answer", { muxMetadata }),
        createMuxMessage("msg_final", "assistant", "", metadata, parts),
      ]) {
        expect((await historyService.appendToHistory("childworkspace", row)).success).toBe(true);
      }
      await streamEnd(taskService, {
        type: "stream-end",
        workspaceId: "childworkspace",
        messageId: "msg_final",
        metadata,
        parts,
      });
    };
    const stepJournal = async () =>
      (await store.getRun(RUN_ID)).steps.map((step) => ({
        status: step.status,
        taskId: step.taskId,
      }));
    return { run, waiting, endStepTurn, created, workspaceMocks, stepJournal };
  }

  test("a live wait fails the step with the worker's cause, once", async () => {
    const { run, waiting, endStepTurn, created, workspaceMocks, stepJournal } = await setUp({
      backgroundFirstWait: false,
    });

    const running = run();
    await waiting.promise;
    await endStepTurn();

    await expect(running).rejects.toThrow(WORKER_COULD_NOT_START);
    expect(created).toHaveLength(1);
    expect(workspaceMocks.create).toHaveBeenCalledTimes(1);
    expect(await stepJournal()).toEqual([{ status: "failed", taskId: "wst_handle" }]);
  });

  test("a resumed run fails the step with the worker's cause, and runs no agent again", async () => {
    const { run, waiting, endStepTurn, created, workspaceMocks, stepJournal } = await setUp({
      backgroundFirstWait: true,
    });

    // The run backgrounds while the step's turn runs; the turn then ends with nobody waiting.
    const first = run();
    await waiting.promise;
    await expect(first).rejects.toBeInstanceOf(WorkflowRunBackgroundedError);
    expect(await stepJournal()).toEqual([{ status: "started", taskId: "wst_handle" }]);
    await endStepTurn();

    await expect(run()).rejects.toThrow(WORKER_COULD_NOT_START);
    expect(created).toHaveLength(1);
    expect(workspaceMocks.create).toHaveBeenCalledTimes(1);
    expect(await stepJournal()).toEqual([{ status: "failed", taskId: "wst_handle" }]);
  });
});
