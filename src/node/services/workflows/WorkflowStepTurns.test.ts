/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/require-await */
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Err, Ok } from "@/common/types/result";
import type { TaskApplyGitPatchArgs } from "@/node/services/taskGitPatchEngine";
import {
  TaskHandleStore,
  type WorkspaceTurnTaskHandleRecord,
  type WorkspaceTurnTaskStatus,
} from "@/node/services/taskHandleStore";
import type { TaskCreateResult } from "@/node/services/taskService";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import {
  AgentReportWaitTimeoutError,
  ForegroundWaitBackgroundedError,
} from "@/node/services/taskWaiters";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  makeWorkspaceTurnCreateMock,
  saveLocalParentWorkspace,
} from "@/node/services/taskService.testHarness";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import { isActiveWorkspaceTurnTaskStatus } from "@/node/services/taskHandleStore";
import { WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR } from "@/node/services/workspaceTurnManager";
import { createWorkspaceTurnManagerHarness } from "@/node/services/workspaceTurnManager.testHarness";
import { createRuntime } from "@/node/runtime/runtimeFactory";
import { nodeSessionLocks } from "@/node/services/sessionLocks/nodeSessionLocks";
import { WorkflowTaskServiceAdapter } from "./WorkflowTaskServiceAdapter";
import { WorkflowRunner } from "./WorkflowRunner";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import { getErrorMessage } from "@/common/utils/errors";
import {
  createWorkflowStepTurnHost,
  replacementHandleId,
  type WorkflowStepTurnHost,
  type WorkflowStepTurnManager,
} from "./WorkflowStepTurns";

const OWNER = "parent_1";
const RUN_ID = "wfr_turns";

type TurnCreateArgs = Parameters<WorkflowStepTurnManager["createWorkspaceTurnWhenSlotFree"]>[0];

function turnRecord(
  handleId: string,
  status: WorkspaceTurnTaskStatus,
  fields: Partial<WorkspaceTurnTaskHandleRecord> = {}
): WorkspaceTurnTaskHandleRecord {
  return {
    kind: "workspace_turn",
    handleId,
    ownerWorkspaceId: OWNER,
    workspaceId: `target-${handleId}`,
    turnId: `turn-${handleId}`,
    status,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:01.000Z",
    createdWorkspace: true,
    disposableWorkspace: true,
    ...fields,
  };
}

/** An in-memory turn manager: records by handle, and each created turn's target runs `RUN_ID`. */
function createFakeStepTurns(options: { stepsRunOnTurns?: boolean } = {}) {
  const records = new Map<string, WorkspaceTurnTaskHandleRecord>();
  const structuredOutputs = new Map<string, unknown>();
  const targetRunIds = new Map<string, string>();
  const created: TurnCreateArgs[] = [];
  const interrupted: string[] = [];
  const stoppedTargets: string[] = [];
  const events: string[] = [];
  const flag = { stepsRunOnTurns: options.stepsRunOnTurns ?? true };
  let nextId = 0;
  const waitForWorkspaceTurn = mock<WorkflowStepTurnManager["waitForWorkspaceTurn"]>(
    async (handleId) => {
      const record = records.get(handleId);
      if (record?.status !== "completed") throw new Error("Workspace turn interrupted");
      return {
        taskId: handleId,
        workspaceId: record.workspaceId,
        updatedAt: record.updatedAt,
        reportMarkdown: record.reportMarkdown ?? "",
        ...(record.title != null ? { title: record.title } : {}),
      };
    }
  );
  const turns: WorkflowStepTurnManager = {
    createWorkspaceTurnWhenSlotFree: async (args) => {
      created.push(args);
      const handleId = args.handleId ?? "wst_unnamed";
      if (records.has(handleId)) return Err("Task.createWorkspaceTurn: taken");
      events.push(`turn:${handleId}`);
      const record = turnRecord(handleId, "running");
      records.set(handleId, record);
      if (args.workflowTask != null) targetRunIds.set(record.workspaceId, args.workflowTask.runId);
      return Ok({
        taskId: handleId,
        kind: "workspace_turn" as const,
        status: "running" as const,
        workspaceId: record.workspaceId,
      });
    },
    waitForWorkspaceTurnCreation: (_handleId, creation) => creation,
    waitForWorkspaceTurn,
    getWorkspaceTurnSnapshot: async (_owner, handleId) => records.get(handleId) ?? null,
    interruptWorkspaceTurn: async (_owner, handleId) => {
      interrupted.push(handleId);
      const record = records.get(handleId);
      if (record == null) return Err("not found");
      records.set(handleId, { ...record, status: "interrupted" });
      return Ok({ workspaceId: record.workspaceId });
    },
    tombstoneWorkspaceTurn: async (_owner, handleId) =>
      records.has(handleId) ? Err("published") : Ok(undefined),
    listWorkspaceTurnTasks: async (_owner, listOptions) =>
      [...records.values()].filter(
        (record) => listOptions?.statuses == null || listOptions.statuses.includes(record.status)
      ),
    resolveWorkspaceTurnPatchKey: async (_owner, taskId) =>
      records.get(taskId)?.workspaceId ?? taskId,
  };
  const host: WorkflowStepTurnHost = {
    turns,
    stepsRunOnTurns: () => flag.stepsRunOnTurns,
    readTurnStructuredOutput: async (_owner, handleId) => structuredOutputs.get(handleId),
    targetWorkflowRunId: (workspaceId) => targetRunIds.get(workspaceId),
    stopTargetDescendants: async (workspaceId) => {
      stoppedTargets.push(workspaceId);
    },
    newHandleId: () => `wst_new${++nextId}`,
  };
  return {
    host,
    stoppedTargets,
    records,
    structuredOutputs,
    targetRunIds,
    created,
    interrupted,
    events,
    flag,
    waitForWorkspaceTurn,
  };
}

/** A task service whose sub-agents are numbered task_<n>, with the turns host given. */
function createTaskService(host: WorkflowStepTurnHost | undefined, events: string[] = []) {
  let nextTask = 0;
  const createMany = mock(
    async (
      args: Array<{ workflowTask: { stepId: string } }>,
      options?: {
        onTaskReserved?: (index: number, result: TaskCreateResult) => Promise<void> | void;
        retires?: ReadonlyArray<{ taskId: string; attemptId: string; nonce: string } | undefined>;
      }
    ) => {
      const results: TaskCreateResult[] = [];
      for (const [index] of args.entries()) {
        nextTask += 1;
        const result = {
          taskId: `task_${nextTask}`,
          kind: "agent" as const,
          status: "running" as const,
        };
        await options?.onTaskReserved?.(index, result);
        events.push(`task:${result.taskId}`);
        results.push(result);
      }
      return Ok(results);
    }
  );
  return {
    create: mock(async () =>
      Ok({ taskId: "task_single", kind: "agent" as const, status: "running" as const })
    ),
    createMany,
    waitForAgentReport: mock(async (taskId: string) => ({ reportMarkdown: `report of ${taskId}` })),
    readAttemptOutcome: mock(async () => ({ kind: "live" as const, executionId: "exec_subagent" })),
    waitForAttemptSettlement: mock(async () => ({ kind: "timeout" as const })),
    claimRetiredAttempt: mock(async () => Ok({ nonce: "nonce_subagent" })),
    tombstoneUnpublishedReservation: mock(async () => Ok(undefined)),
    terminateAllDescendantAgentTasks: mock(
      async (_workspaceId: string, options?: { onStopsReleased?: () => Promise<void> }) => {
        await options?.onStopsReleased?.();
        return [];
      }
    ),
    requestAgentFinalReportForTimeout: mock(async () => "prompted" as const),
    failAgentTaskForHardTimeout: mock(async () => undefined),
    workflowStepTurnHost: () => host,
  };
}

function createAdapter(taskService: ReturnType<typeof createTaskService>) {
  return new WorkflowTaskServiceAdapter({
    taskService,
    parentWorkspaceId: OWNER,
    workflowRunId: RUN_ID,
    workflowName: "demo",
    defaultAgentId: "exec",
  });
}

describe("workflow steps on workspace turns", () => {
  test("a turn's record answers the runner's attempt reads, one outcome per status", async () => {
    const fake = createFakeStepTurns();
    fake.records.set("wst_queued", turnRecord("wst_queued", "queued"));
    fake.records.set("wst_starting", turnRecord("wst_starting", "starting"));
    fake.records.set("wst_running", turnRecord("wst_running", "running"));
    fake.records.set(
      "wst_done",
      turnRecord("wst_done", "completed", { reportMarkdown: "Done", title: "Step" })
    );
    fake.structuredOutputs.set("wst_done", { answer: 42 });
    fake.records.set("wst_stopped", turnRecord("wst_stopped", "interrupted"));
    fake.records.set("wst_failed", turnRecord("wst_failed", "error", { error: "model refused" }));
    const taskService = createTaskService(fake.host);
    const adapter = createAdapter(taskService);
    const read = (taskId: string) => adapter.readSettledAgentResult!(taskId);

    expect(await read("wst_missing")).toMatchObject({ kind: "indeterminate", code: "no-record" });
    for (const handleId of ["wst_queued", "wst_starting", "wst_running"]) {
      expect(await read(handleId)).toEqual({ kind: "live", executionId: handleId });
    }
    expect(await read("wst_done")).toEqual({
      kind: "reported",
      report: {
        taskId: "wst_done",
        reportMarkdown: "Done",
        title: "Step",
        structuredOutput: { answer: 42 },
      },
    });
    expect(await read("wst_stopped")).toEqual({
      kind: "terminal-no-report",
      attemptId: "wst_stopped",
    });
    expect(await read("wst_failed")).toEqual({
      kind: "terminal-no-report",
      attemptId: "wst_failed",
      failure: { errorMessage: "model refused" },
    });
    // A sub-agent attempt still reads its row.
    expect(await read("task_old")).toEqual({ kind: "live", executionId: "exec_subagent" });
    expect(taskService.readAttemptOutcome).toHaveBeenCalledTimes(1);

    // A settlement wait maps the same record after waiting, and its bound running out is a timeout.
    fake.waitForWorkspaceTurn.mockImplementationOnce(async () => {
      throw new Error("Timed out waiting for workspace turn");
    });
    expect(await adapter.waitForAttemptSettlement!("wst_running", { timeoutMs: 5 })).toEqual({
      kind: "timeout",
    });
    expect(await adapter.waitForAttemptSettlement!("wst_stopped", { timeoutMs: 5 })).toEqual({
      kind: "terminal-no-report",
      attemptId: "wst_stopped",
    });
  });

  test("a step's wait returns the turn's result and names its ends as the runner reads them", async () => {
    const fake = createFakeStepTurns();
    fake.records.set("wst_done", turnRecord("wst_done", "completed", { reportMarkdown: "Done" }));
    fake.structuredOutputs.set("wst_done", { answer: 42 });
    fake.records.set("wst_stopped", turnRecord("wst_stopped", "interrupted"));
    fake.records.set("wst_failed", turnRecord("wst_failed", "error", { error: "model refused" }));
    fake.records.set("wst_running", turnRecord("wst_running", "running"));
    const adapter = createAdapter(createTaskService(fake.host));
    const spec = { id: "step", prompt: "Run" };
    const waitError = async (taskId: string) =>
      await adapter.waitForAgentTask(taskId, spec).then(
        () => null,
        (error: unknown) => error as Error
      );

    expect(await adapter.waitForAgentTask("wst_done", spec)).toEqual({
      taskId: "wst_done",
      reportMarkdown: "Done",
      structuredOutput: { answer: 42 },
    });
    expect((await waitError("wst_stopped"))?.message).toBe("Task interrupted");
    expect((await waitError("wst_missing"))?.message).toBe("Task not found");
    fake.waitForWorkspaceTurn.mockImplementationOnce(async () => {
      throw new Error("model refused");
    });
    expect((await waitError("wst_failed"))?.message).toBe("model refused");
    fake.waitForWorkspaceTurn.mockImplementationOnce(async () => {
      throw new Error("Timed out waiting for workspace turn");
    });
    expect((await waitError("wst_running"))?.name).toBe("AgentReportWaitTimeoutError");
    fake.waitForWorkspaceTurn.mockImplementationOnce(async () => {
      throw new ForegroundWaitBackgroundedError();
    });
    expect(await waitError("wst_running")).toBeInstanceOf(ForegroundWaitBackgroundedError);
  });

  test("a step's wait with no bound of its own lasts as long as a sub-agent's", async () => {
    // A turn that ends 5 minutes in, on a virtual clock: the manager's wait rejects at its bound,
    // and with no bound uses its own default (2 minutes).
    const fake = createFakeStepTurns();
    const endsAtMs = 5 * 60 * 1000;
    fake.records.set("wst_slow", turnRecord("wst_slow", "completed", { reportMarkdown: "Done" }));
    fake.waitForWorkspaceTurn.mockImplementation(async (handleId, options) => {
      if ((options.timeoutMs ?? 120_000) < endsAtMs) {
        throw new Error("Timed out waiting for workspace turn");
      }
      return { taskId: handleId, workspaceId: "target", updatedAt: "now", reportMarkdown: "Done" };
    });
    const adapter = createAdapter(createTaskService(fake.host));

    expect(await adapter.waitForAgentTask("wst_slow", { id: "step", prompt: "Run" })).toEqual({
      taskId: "wst_slow",
      reportMarkdown: "Done",
    });
    // The step's own bound still decides when it names one.
    await expect(
      adapter.waitForAgentTask("wst_slow", { id: "step", prompt: "Run" }, { timeoutMs: 60_000 })
    ).rejects.toMatchObject({ name: "AgentReportWaitTimeoutError" });
  });

  test("a new attempt follows the experiment, and a replacement keeps its prior attempt's path", async () => {
    const fake = createFakeStepTurns({ stepsRunOnTurns: true });
    const taskService = createTaskService(fake.host, fake.events);
    const adapter = createAdapter(taskService);
    const reserved: string[] = [];
    const onTaskCreated = (index: number, taskId: string) => {
      reserved.push(`${index}:${taskId}`);
      fake.events.push(`reserved:${taskId}`);
    };
    const outputSchema = { type: "object", properties: { answer: { type: "number" } } };

    const onTurn = await adapter.createAgentTasks(
      [
        {
          id: "check",
          prompt: "Check it",
          isolation: "none",
          onRefusal: "fail",
          outputSchema,
          modelString: "anthropic:claude-opus-4-6",
        },
      ],
      { onTaskCreated }
    );
    expect(onTurn).toEqual([{ taskId: "wst_new1", status: "queued" }]);
    expect(fake.events).toEqual(["reserved:wst_new1", "turn:wst_new1"]);
    expect(fake.created[0]).toMatchObject({
      ownerWorkspaceId: OWNER,
      prompt: "Check it",
      title: "check",
      agentId: "exec",
      modelString: "anthropic:claude-opus-4-6",
      isolation: "none",
      onRefusal: "fail",
      workspace: { mode: "new", disposable: true },
      workflowTask: { runId: RUN_ID, stepId: "check", workflowName: "demo", outputSchema },
    });
    expect(taskService.createMany).not.toHaveBeenCalled();

    // Flag off: a new attempt is a sub-agent, a turn's replacement is a turn with its fixed ID, and
    // a sub-agent's replacement is a sub-agent that consumes its claim.
    fake.flag.stepsRunOnTurns = false;
    reserved.length = 0;
    const mixed = await adapter.createAgentTasks(
      [
        { id: "fresh", prompt: "Fresh" },
        { id: "redo-turn", prompt: "Redo turn" },
        { id: "redo-task", prompt: "Redo task" },
      ],
      {
        onTaskCreated,
        retires: [
          undefined,
          { taskId: "wst_prior", attemptId: "wst_prior", nonce: replacementHandleId("wst_prior") },
          { taskId: "task_prior", attemptId: "att_prior", nonce: "nonce_prior" },
        ],
      }
    );
    const replacementId = replacementHandleId("wst_prior");
    expect(mixed).toEqual([
      { taskId: "task_1", status: "running" },
      { taskId: replacementId, status: "queued" },
      { taskId: "task_2", status: "running" },
    ]);
    expect(reserved).toEqual(["0:task_1", "2:task_2", `1:${replacementId}`]);
    expect(fake.created[1]?.handleId).toBe(replacementId);
    const [subagentArgs, subagentOptions] = taskService.createMany.mock.calls[0] ?? [];
    expect(subagentArgs?.map((args) => args.workflowTask.stepId)).toEqual(["fresh", "redo-task"]);
    expect(subagentOptions?.retires).toEqual([
      undefined,
      { taskId: "task_prior", attemptId: "att_prior", nonce: "nonce_prior" },
    ]);
  });

  test("an ended turn is retired once: its replacement ID is the claim", async () => {
    const fake = createFakeStepTurns();
    fake.records.set("wst_live", turnRecord("wst_live", "running"));
    fake.records.set("wst_stopped", turnRecord("wst_stopped", "interrupted"));
    fake.records.set("wst_failed", turnRecord("wst_failed", "error"));
    const taskService = createTaskService(fake.host);
    const adapter = createAdapter(taskService);
    const claimant = { stepId: "step", inputHash: "hash" };

    expect((await adapter.claimRetiredAttempt!("wst_live", "wst_live", claimant)).success).toBe(
      false
    );
    expect(await adapter.claimRetiredAttempt!("wst_stopped", "wst_stopped", claimant)).toEqual({
      success: true,
      nonce: replacementHandleId("wst_stopped"),
    });
    expect((await adapter.claimRetiredAttempt!("wst_failed", "wst_failed", claimant)).success).toBe(
      true
    );
    expect(taskService.claimRetiredAttempt).not.toHaveBeenCalled();
    expect(replacementHandleId("wst_stopped")).toMatch(/^wst_r[0-9a-f]{20}$/);
    expect(replacementHandleId("wst_stopped")).not.toBe(replacementHandleId("wst_failed"));
  });

  test("a hard timeout interrupts the step's turn, and a run's stop interrupts only its own turns", async () => {
    const fake = createFakeStepTurns();
    const taskService = createTaskService(fake.host);
    const adapter = createAdapter(taskService);
    const [mine] = await adapter.createAgentTasks([{ id: "mine", prompt: "Mine" }]);
    const [timedOut] = await adapter.createAgentTasks([{ id: "slow", prompt: "Slow" }]);
    fake.records.set("wst_other_run", turnRecord("wst_other_run", "running"));
    fake.targetRunIds.set("target-wst_other_run", "wfr_other");
    fake.records.set("wst_ended", turnRecord("wst_ended", "completed"));
    fake.targetRunIds.set("target-wst_ended", RUN_ID);

    await adapter.failAgentTaskForHardTimeout(timedOut.taskId, {
      workflowRunId: RUN_ID,
      stepId: "slow",
      inputHash: "hash",
      reason: "hard timeout",
    });
    expect(fake.interrupted).toEqual([timedOut.taskId]);
    expect(fake.stoppedTargets).toEqual([`target-${timedOut.taskId}`]);
    expect(taskService.failAgentTaskForHardTimeout).not.toHaveBeenCalled();
    expect(
      await adapter.requestAgentFinalReportForTimeout(mine.taskId, {
        workflowRunId: RUN_ID,
        stepId: "mine",
        inputHash: "hash",
        finalizationToken: "token",
      })
    ).toBe("not_active");

    const settled = mock(async () => undefined);
    await adapter.interruptRun({ onChildrenSettled: settled });
    expect(fake.interrupted).toEqual([timedOut.taskId, mine.taskId]);
    // Each target of this run has its sub-agents stopped, an ended turn's included.
    expect(fake.stoppedTargets.slice(1)).toEqual([
      `target-${mine.taskId}`,
      `target-${timedOut.taskId}`,
      "target-wst_ended",
    ]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(taskService.terminateAllDescendantAgentTasks).toHaveBeenCalledTimes(1);
  });

  test("a turn's patch applies from its target's key under the ID its result shows", async () => {
    const fake = createFakeStepTurns();
    fake.records.set("wst_done", turnRecord("wst_done", "completed"));
    const appliedKeys: string[] = [];
    const lockedKeys: string[] = [];
    const taskService = {
      ...createTaskService(fake.host),
      withGitPatchArtifactOperationLock: async <T>(taskId: string, operation: () => Promise<T>) => {
        lockedKeys.push(taskId);
        return await operation();
      },
    };
    const adapter = new WorkflowTaskServiceAdapter({
      taskService,
      parentWorkspaceId: OWNER,
      workflowRunId: RUN_ID,
      defaultAgentId: "exec",
      getProjectTrusted: () => true,
      patchToolConfig: {
        sessionLocks: nodeSessionLocks,
        cwd: "/repo",
        runtime: createRuntime({ type: "local", srcBaseDir: "/tmp" }),
        runtimeTempDir: "/tmp",
      },
      patchEngine: {
        applyPatch: async (_config, args: TaskApplyGitPatchArgs) => {
          appliedKeys.push(args.task_id);
          return {
            success: true as const,
            taskId: args.task_id,
            dryRun: args.dry_run === true,
            projectResults: [
              { projectPath: "/repo", projectName: "repo", status: "applied" as const },
            ],
          };
        },
      },
    });

    const result = await adapter.applyPatch({
      id: "apply",
      sourceTaskId: "wst_done",
      target: "parent",
      threeWay: true,
      force: false,
    });
    expect(appliedKeys).toEqual(["target-wst_done", "target-wst_done"]);
    expect(lockedKeys).toEqual(["target-wst_done"]);
    expect(result).toMatchObject({ success: true, taskId: "wst_done" });
  });
});

/** Settles once step `taskId`'s turn runs: a wait bounded at 1 ms runs out only once it exists. */
async function untilTurnRuns(adapter: WorkflowTaskServiceAdapter, taskId: string): Promise<void> {
  const wait = adapter.waitForAgentTask(taskId, { id: "step", prompt: "Run" }, { timeoutMs: 1 });
  await expect(wait).rejects.toBeInstanceOf(AgentReportWaitTimeoutError);
}

describe("workflow steps on a real turn manager", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "mux-workflow-step-turns-"));
  });

  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  async function setUp(
    options: {
      sendMessage?: WorkspaceHost["sendMessage"];
      /**
       * Agent definitions (frontmatter lines by ID) written once the target exists. A local target
       * runs in its project's checkout, so these are what the target reads after its creation,
       * where the owner's check read the definitions before it.
       */
      targetAgents?: Record<string, string[]>;
    } = {}
  ) {
    const config = await createTestConfig(rootDir);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const createTarget = makeWorkspaceTurnCreateMock(config, projectPath);
    const create = mock(async (...args: Parameters<WorkspaceHost["create"]>) => {
      const created = await createTarget(...args);
      for (const [agentId, lines] of Object.entries(options.targetAgents ?? {})) {
        await writeAgent(projectPath, agentId, lines);
      }
      return created;
    });
    // Removing a workspace disposes its session, and disposal joins the session's send in flight
    // (#5029): a removal from inside that send's own callbacks never returns.
    const sendsInFlight = new Map<string, Promise<unknown>>();
    const send = options.sendMessage;
    const sendMessage =
      send != null
        ? mock((...args: Parameters<WorkspaceHost["sendMessage"]>) => {
            const sent = send(...args);
            sendsInFlight.set(args[0], sent);
            return sent.finally(() => sendsInFlight.delete(args[0]));
          })
        : undefined;
    const remove = mock(
      async (
        workspaceId: string,
        _force?: boolean,
        removeOptions?: { beforeRemove?: () => Promise<boolean> }
      ) => {
        await sendsInFlight.get(workspaceId);
        await removeOptions?.beforeRemove?.();
        return Ok(undefined);
      }
    );
    const { taskService: manager, taskHost } = createWorkspaceTurnManagerHarness(config, {
      aiService: createAIServiceMocks(config).aiService,
      workspaceService: createWorkspaceServiceMocks({
        create,
        remove,
        ...(sendMessage != null ? { sendMessage } : {}),
      }).workspaceService,
    });
    const host = createWorkflowStepTurnHost({
      turns: manager,
      config,
      stepsRunOnTurns: () => true,
      stopTargetDescendants: () => Promise.resolve(),
    });
    const taskServices: Array<ReturnType<typeof createTaskService>> = [];
    const adapterFor = () => {
      const taskService = createTaskService(host);
      taskServices.push(taskService);
      return new WorkflowTaskServiceAdapter({
        taskService,
        parentWorkspaceId: parentId,
        workflowRunId: RUN_ID,
        defaultAgentId: "exec",
      });
    };
    return {
      config,
      parentId,
      projectPath,
      manager,
      taskHost,
      create,
      remove,
      adapterFor,
      taskServices,
    };
  }

  /** A project agent definition in a checkout, with the given frontmatter lines. */
  async function writeAgent(checkout: string, agentId: string, lines: string[]) {
    const agentsDir = path.join(checkout, ".mux", "agents");
    await fsPromises.mkdir(agentsDir, { recursive: true });
    await fsPromises.writeFile(
      path.join(agentsDir, `${agentId}.md`),
      ["---", `name: ${agentId}`, "description: d", "base: exec", ...lines, "---", "Body."].join(
        "\n"
      )
    );
  }

  /** A one-step run of the owner, whose step runs agent `agentId`. */
  async function createOneStepRun(sessionDir: string, ownerWorkspaceId: string, agentId: string) {
    const store = new WorkflowRunStore({ sessionDir, staleLeaseMs: 100 });
    await store.createRun({
      id: RUN_ID,
      workspaceId: ownerWorkspaceId,
      workflow: { name: "one", description: "One step", scope: "built-in", executable: true },
      source: `export default function workflow({ agent }) {
  return { reportMarkdown: agent("Run", { id: "step", agentId: ${JSON.stringify(agentId)} }) };
}
`,
      args: {},
      agentOutputSchemaRequired: false,
      now: "2026-12-15T00:00:00.000Z",
    });
    return store;
  }

  async function runToEnd(store: WorkflowRunStore, adapter: WorkflowTaskServiceAdapter) {
    const runner = new WorkflowRunner({
      runStore: store,
      runtimeFactory: new QuickJSRuntimeFactory(),
      taskAdapter: adapter,
      runnerId: "runner-a",
    });
    const ended = await runner.run(RUN_ID).then(
      () => "resolved",
      (error: unknown) => getErrorMessage(error)
    );
    const steps = (await store.getRun(RUN_ID)).steps;
    return { ended, steps: steps.map((step) => [step.stepId, step.status]) };
  }

  // A step's turn can end before its step's wait is attached, or while it waits: its send is
  // refused, or accepted and then fails before its stream starts (live run case3, an agent the
  // stream refused). The run must hear it either way: the step fails with the send's error and
  // the journal records the failure, as a sub-agent step's failed launch does.
  const SEND_ERROR = "Agent 'explore' is not selectable for explicit agent requests.";
  const sendError = { type: "unknown" as const, raw: SEND_ERROR };
  test.each<{ label: string; sendMessage: WorkspaceHost["sendMessage"] }>([
    { label: "is refused", sendMessage: () => Promise.resolve(Err(sendError)) },
    {
      label: "fails after acceptance, before the send returns",
      sendMessage: async (_workspaceId, _message, _options, internal) => {
        await internal?.onAccepted?.();
        await internal?.onAcceptedPreStreamFailure?.(sendError);
        return Ok(undefined);
      },
    },
    {
      label: "is canceled from inside it",
      sendMessage: async (_workspaceId, _message, _options, internal) => {
        await internal?.onCanceled?.(SEND_ERROR);
        return Err(sendError);
      },
    },
    {
      label: "fails after acceptance, once its stream starts in the background",
      sendMessage: async (_workspaceId, _message, _options, internal) => {
        await internal?.onAccepted?.();
        setTimeout(() => void internal?.onAcceptedPreStreamFailure?.(sendError), 20);
        return Ok(undefined);
      },
    },
  ])("a run whose step's send $label fails the step", async ({ sendMessage }) => {
    const { parentId, adapterFor } = await setUp({ sendMessage });
    using tmp = new DisposableTempDir("workflow-step-turn-send-failure");
    const store = await createOneStepRun(tmp.path, parentId, "explore");

    const { ended, steps } = await runToEnd(store, adapterFor());
    expect(ended).toContain(SEND_ERROR);
    expect(steps).toEqual([["step", "failed"]]);
  });

  // The created target's checkout decides its agent after creation, and can read another
  // definition than the owner's. One that refuses the step's agent (disabled, or barred from
  // workflow children) fails the step and removes the target, never leaves the step waiting; a
  // hidden agent is no refusal for a step, whose rule is the workflow-child one.
  test("a step whose target's own definition disables its agent fails, and the target is removed", async () => {
    const { parentId, projectPath, remove, adapterFor } = await setUp({
      targetAgents: { stepper: ["disabled: true"] },
    });
    await writeAgent(projectPath, "stepper", []);
    using tmp = new DisposableTempDir("workflow-step-turn-target-refusal");
    const store = await createOneStepRun(tmp.path, parentId, "stepper");

    const { ended, steps } = await runToEnd(store, adapterFor());
    expect(ended).not.toBe("resolved");
    expect(steps).toEqual([["step", "failed"]]);
    expect(remove.mock.calls.map((call) => call[0])).toEqual(["childworkspace"]);
  });

  test("a step whose target's own definition hides its agent runs", async () => {
    const { parentId, projectPath, manager, remove, adapterFor } = await setUp({
      targetAgents: { stepper: ["ui:", "  hidden: true"] },
    });
    await writeAgent(projectPath, "stepper", []);
    const adapter = adapterFor();
    try {
      const [step] = await adapter.createAgentTasks([
        { id: "step", prompt: "Run", agentId: "stepper" },
      ]);
      const taskId = step?.taskId ?? "";
      await untilTurnRuns(adapter, taskId);
      const turn = await manager.getWorkspaceTurnSnapshot(parentId, taskId);
      expect(isActiveWorkspaceTurnTaskStatus(turn?.status)).toBe(true);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      await adapter.interruptRun();
    }
  });

  test("two runners that replace one turn make one replacement turn", async () => {
    const { config, parentId, create, adapterFor } = await setUp();
    await new TaskHandleStore(config).upsertWorkspaceTurn(
      turnRecord("wst_prior", "interrupted", {
        ownerWorkspaceId: parentId,
        workspaceId: "gone-target",
        createdWorkspace: false,
        disposableWorkspace: false,
      })
    );
    const [first, second] = [adapterFor(), adapterFor()];
    const claimant = { stepId: "step", inputHash: "hash" };
    const claims = await Promise.all(
      [first, second].map((adapter) =>
        adapter.claimRetiredAttempt!("wst_prior", "wst_prior", claimant)
      )
    );
    const replace = (adapter: WorkflowTaskServiceAdapter) => {
      const claim = claims[0];
      if (!claim?.success) throw new Error("the prior turn must be claimable");
      return adapter.createAgentTasks([{ id: "step", prompt: "Redo the step" }], {
        retires: [{ taskId: "wst_prior", attemptId: "wst_prior", nonce: claim.nonce }],
      });
    };

    const [firstCreated, secondCreated] = await Promise.all([replace(first), replace(second)]);
    const replacementId = replacementHandleId("wst_prior");
    expect(firstCreated).toEqual([{ taskId: replacementId, status: "queued" }]);
    expect(secondCreated).toEqual([{ taskId: replacementId, status: "queued" }]);
    // Each runner's step awaits the one replacement turn.
    await Promise.all([untilTurnRuns(first, replacementId), untilTurnRuns(second, replacementId)]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(
      (await new TaskHandleStore(config).listWorkspaceTurns(parentId)).map((r) => r.handleId).sort()
    ).toEqual([replacementId, "wst_prior"].sort());
  });

  test("a step's refusal policy reaches its turn's target, as a sub-agent's row carries it", async () => {
    const { config, adapterFor } = await setUp();

    const adapter = adapterFor();
    const [created] = await adapter.createAgentTasks([
      { id: "verify", prompt: "Verify", onRefusal: "fail" },
    ]);
    await untilTurnRuns(adapter, created.taskId);
    expect(findWorkspaceInConfig(config, "childworkspace")).toMatchObject({
      taskOnRefusal: "fail",
      workflowTask: { runId: RUN_ID, stepId: "verify" },
    });
  });

  test("a tombstone refuses a late turn as its step's error, and a published turn refuses the tombstone", async () => {
    const { adapterFor } = await setUp();
    const adapter = adapterFor();
    const lateId = replacementHandleId("wst_prior");

    expect(await adapter.tombstoneUnpublishedTask!(lateId)).toEqual({ success: true });
    const [late] = await adapter.createAgentTasks([{ id: "step", prompt: "Redo" }], {
      retires: [{ taskId: "wst_prior", attemptId: "wst_prior", nonce: lateId }],
    });
    expect(late.taskId).toBe(lateId);
    await expect(adapter.waitForAgentTask(lateId, { id: "step", prompt: "Redo" })).rejects.toThrow(
      WORKSPACE_TURN_HANDLE_TOMBSTONED_ERROR
    );
    // Its journaled ID names no turn, which a resumed runner tombstones and runs afresh.
    expect(await adapter.readSettledAgentResult!(lateId)).toMatchObject({
      kind: "indeterminate",
      code: "no-record",
    });

    const [published] = await adapter.createAgentTasks([{ id: "step", prompt: "Run" }]);
    await untilTurnRuns(adapter, published.taskId);
    expect(await adapter.tombstoneUnpublishedTask!(published.taskId)).toEqual({
      success: false,
      error: "published",
    });
  });

  // A queued sub-agent's wait is its owner's backgroundable foreground wait before the sub-agent
  // runs; a step's wait for a turn that waits for its slot is one too.
  test("a step waiting for its slot is backgrounded by a message queued for its owner", async () => {
    const { config, parentId, taskHost, adapterFor } = await setUp();
    await config.editConfig((cfg) => ({
      ...cfg,
      taskSettings: { ...cfg.taskSettings, maxParallelAgentTasks: 1, maxTaskNestingDepth: 3 },
    }));
    const adapter = adapterFor();
    const [running] = await adapter.createAgentTasks([{ id: "running", prompt: "Hold the slot" }]);
    await untilTurnRuns(adapter, running.taskId);
    const queuedSpec = { id: "queued", prompt: "Wait for the slot" };
    const [queued] = await adapter.createAgentTasks([queuedSpec]);
    try {
      const unbackgroundable = adapter.waitForAgentTask(queued.taskId, queuedSpec, {
        backgroundOnMessageQueued: false,
      });
      const wait = adapter.waitForAgentTask(queued.taskId, queuedSpec);

      // Only the wait that may be backgrounded is.
      expect(taskHost.backgroundForegroundWaitsForWorkspace(parentId)).toBe(1);
      await expect(wait).rejects.toBeInstanceOf(ForegroundWaitBackgroundedError);
      // The other still waits for its slot, until the run stops.
      const stopped = unbackgroundable.then(
        () => "resolved",
        (error: unknown) => error
      );
      await adapter.interruptRun();
      expect(await stopped).toMatchObject({
        message: expect.stringContaining("Workflow agent reservation failed") as unknown,
      });
    } finally {
      await adapter.interruptRun();
    }
  });

  // A sub-agent of a scratch owner shares the owner's scratch folder, and one of a multi-project
  // owner forks every project; a turn would get an empty scratch chat, or be refused.
  test.each([
    { label: "a scratch owner's", owner: { kind: "scratch" as const } },
    {
      label: "a multi-project owner's",
      owner: {
        projects: [
          { projectPath: "/repo/a", projectName: "a" },
          { projectPath: "/repo/b", projectName: "b" },
        ],
      },
    },
  ])("$label new step runs as a sub-agent with the flag on", async ({ owner }) => {
    const { config, parentId, create, adapterFor, taskServices } = await setUp();
    await config.editConfig((cfg) => {
      const entry = findWorkspaceEntry(cfg, parentId);
      if (entry == null) throw new Error("the owner must exist");
      Object.assign(entry.workspace, owner);
      return cfg;
    });

    const [step] = await adapterFor().createAgentTasks([{ id: "step", prompt: "Run" }]);
    expect(step).toEqual({ taskId: "task_1", status: "running" });
    expect(taskServices[0]?.createMany).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });
});
