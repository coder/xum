/* eslint-disable @typescript-eslint/await-thenable, @typescript-eslint/require-await */
import { describe, expect, mock, test } from "bun:test";

import { Ok } from "@/common/types/result";
import type { WorkspaceTurnTaskHandleRecord } from "@/node/services/taskHandleStore";
import type { TaskCreateResult } from "@/node/services/taskService";
import { ForegroundWaitBackgroundedError } from "@/node/services/taskWaiters";
import { QuickJSRuntimeFactory } from "@/node/services/ptc/quickjsRuntime";
import { DisposableTempDir } from "@/node/services/tempDir";
import { WorkflowRunBackgroundedError, WorkflowRunner } from "./WorkflowRunner";
import { WorkflowRunStore } from "./WorkflowRunStore";
import { WorkflowTaskServiceAdapter } from "./WorkflowTaskServiceAdapter";
import type { WorkflowStepTurnHost, WorkflowStepTurnManager } from "./WorkflowStepTurns";
import { hashWorkflowStepInput } from "./workflowReplayKey";

const OWNER = "workspace-1";
const RUN_ID = "wfr_flip";
const SOURCE = `export default function workflow({ agent }) {
  const first = agent("First", { id: "first" });
  const second = agent("Second", { id: "second" });
  const third = agent("Third", { id: "third" });
  return { reportMarkdown: [first, second, third].join(" / ") };
}
`;

/**
 * One backend's task service across two runs of one workflow: sub-agents and turns both start
 * running, and the step named `second` backgrounds its first wait (the run's first pass ends
 * there) and then completes.
 */
function createBackend() {
  const flag = { stepsRunOnTurns: false };
  const turns = new Map<string, WorkspaceTurnTaskHandleRecord>();
  const tasks = new Map<string, string>();
  const backgrounded = new Set<string>();
  const counts = { tasksCreated: 0, turnsCreated: 0 };
  let handleIds = 0;
  const waitedOn: string[] = [];
  const reportOf = (taskId: string) => `report of ${tasks.get(taskId) ?? taskId}`;
  /** The second step's first wait backgrounds the run; every other wait completes. */
  const settle = (taskId: string) => {
    waitedOn.push(taskId);
    if (tasks.get(taskId) === "second" && !backgrounded.has(taskId)) {
      backgrounded.add(taskId);
      throw new ForegroundWaitBackgroundedError();
    }
  };

  const turnManager: Pick<
    WorkflowStepTurnManager,
    | "createWorkspaceTurnWhenSlotFree"
    | "waitForWorkspaceTurnCreation"
    | "waitForWorkspaceTurn"
    | "getWorkspaceTurnSnapshot"
  > = {
    createWorkspaceTurnWhenSlotFree: async (args) => {
      counts.turnsCreated += 1;
      const handleId = args.handleId ?? "wst_unnamed";
      tasks.set(handleId, args.workflowTask?.stepId ?? "");
      turns.set(handleId, {
        kind: "workspace_turn",
        handleId,
        ownerWorkspaceId: OWNER,
        workspaceId: `target-${handleId}`,
        turnId: `turn-${handleId}`,
        status: "running",
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        createdWorkspace: true,
        disposableWorkspace: true,
      });
      return Ok({
        taskId: handleId,
        kind: "workspace_turn" as const,
        status: "running" as const,
        workspaceId: `target-${handleId}`,
      });
    },
    waitForWorkspaceTurnCreation: (_handleId, creation) => creation,
    waitForWorkspaceTurn: async (handleId) => {
      settle(handleId);
      const record = turns.get(handleId);
      if (record == null) throw new Error("Workspace turn not found or out of scope");
      turns.set(handleId, { ...record, status: "completed", reportMarkdown: reportOf(handleId) });
      return {
        taskId: handleId,
        workspaceId: record.workspaceId,
        updatedAt: record.updatedAt,
        reportMarkdown: reportOf(handleId),
      };
    },
    getWorkspaceTurnSnapshot: async (_owner, handleId) => turns.get(handleId) ?? null,
  };
  const host = {
    turns: turnManager as WorkflowStepTurnManager,
    stepsRunOnTurns: () => flag.stepsRunOnTurns,
    readTurnStructuredOutput: async () => undefined,
    targetWorkflowRunId: () => RUN_ID,
    stopTargetDescendants: () => Promise.resolve(),
    newHandleId: () => `wst_turn${++handleIds}`,
  } satisfies WorkflowStepTurnHost;

  const taskService = {
    create: mock(async () => {
      throw new Error("a workflow step reserves through createMany");
    }),
    createMany: mock(
      async (
        args: Array<{ workflowTask: { stepId: string } }>,
        options?: {
          onTaskReserved?: (index: number, result: TaskCreateResult) => Promise<void> | void;
        }
      ) => {
        const results: TaskCreateResult[] = [];
        for (const [index, taskArgs] of args.entries()) {
          counts.tasksCreated += 1;
          const result = {
            taskId: `task_${counts.tasksCreated}`,
            kind: "agent" as const,
            status: "running" as const,
          };
          tasks.set(result.taskId, taskArgs.workflowTask.stepId);
          await options?.onTaskReserved?.(index, result);
          results.push(result);
        }
        return Ok(results);
      }
    ),
    // A plan step's sub-agent reports its plan file, as publishProposedPlan does.
    waitForAgentReport: async (taskId: string) => {
      settle(taskId);
      const plans = tasks.get(taskId) === "plan" ? { planFilePath: `/plans/${taskId}.md` } : {};
      return { reportMarkdown: reportOf(taskId), ...plans };
    },
    // A sub-agent this backend still runs is live until its report.
    readAttemptOutcome: async (taskId: string) =>
      tasks.has(taskId)
        ? { kind: "live" as const, executionId: `exec_${taskId}` }
        : { kind: "indeterminate" as const, reason: "no row", code: "no-record" as const },
    claimRetiredAttempt: async () => Ok({ nonce: "nonce" }),
    tombstoneUnpublishedReservation: async () => Ok(undefined),
    workflowStepTurnHost: () => host,
  };
  return { flag, counts, waitedOn, tasks, taskService };
}

async function createStore(sessionDir: string, source = SOURCE) {
  const store = new WorkflowRunStore({ sessionDir, staleLeaseMs: 100 });
  await store.createRun({
    id: RUN_ID,
    workspaceId: OWNER,
    workflow: {
      name: "flip",
      description: "Two steps",
      scope: "built-in" as const,
      executable: true,
    },
    source,
    args: {},
    agentOutputSchemaRequired: false,
    now: "2026-12-15T00:00:00.000Z",
  });
  return store;
}

function createRunner(store: WorkflowRunStore, backend: ReturnType<typeof createBackend>) {
  return new WorkflowRunner({
    runStore: store,
    runtimeFactory: new QuickJSRuntimeFactory(),
    taskAdapter: new WorkflowTaskServiceAdapter({
      taskService: backend.taskService,
      parentWorkspaceId: OWNER,
      workflowRunId: RUN_ID,
      defaultAgentId: "exec",
    }),
    runnerId: "runner-a",
  });
}

const stepTaskIds = async (store: WorkflowRunStore) =>
  Object.fromEntries(
    (await store.getRun(RUN_ID)).steps.map((step) => [step.stepId, [step.status, step.taskId]])
  );

describe("a workflow step's path across an experiment flip", () => {
  for (const firstRunOnTurns of [true, false]) {
    const firstPath = firstRunOnTurns ? "turns" : "sub-agents";
    test(`steps started on ${firstPath} resume on ${firstPath} after the flag flips, and a new one follows the flag`, async () => {
      using tmp = new DisposableTempDir("workflow-step-turns-flip");
      const store = await createStore(tmp.path);
      const backend = createBackend();
      backend.flag.stepsRunOnTurns = firstRunOnTurns;

      // First pass: `first` completes, `second` is started and still running when the run
      // backgrounds, and `third` has not started.
      await expect(createRunner(store, backend).run(RUN_ID)).rejects.toBeInstanceOf(
        WorkflowRunBackgroundedError
      );
      const [firstId, secondId] = firstRunOnTurns
        ? ["wst_turn1", "wst_turn2"]
        : ["task_1", "task_2"];
      expect(await stepTaskIds(store)).toEqual({
        first: ["completed", firstId],
        second: ["started", secondId],
      });
      expect(backend.counts).toEqual(
        firstRunOnTurns
          ? { tasksCreated: 0, turnsCreated: 2 }
          : { tasksCreated: 2, turnsCreated: 0 }
      );

      backend.flag.stepsRunOnTurns = !firstRunOnTurns;
      backend.waitedOn.length = 0;
      await expect(createRunner(store, backend).run(RUN_ID)).resolves.toEqual({
        reportMarkdown: "report of first / report of second / report of third",
      });

      // (a) The completed step replays from its row and (b) the live one reattaches to its ID,
      // neither creating anything; only the new step is created, on the flipped path.
      const thirdId = firstRunOnTurns ? "task_1" : "wst_turn1";
      expect(backend.counts).toEqual(
        firstRunOnTurns
          ? { tasksCreated: 1, turnsCreated: 2 }
          : { tasksCreated: 2, turnsCreated: 1 }
      );
      expect(backend.waitedOn).toEqual([secondId, thirdId]);
      expect(await stepTaskIds(store)).toEqual({
        first: ["completed", firstId],
        second: ["completed", secondId],
        third: ["completed", thirdId],
      });
    });
  }

  test("an old journal row replays as before with the flag on", async () => {
    using tmp = new DisposableTempDir("workflow-step-turns-old-journal");
    const store = await createStore(tmp.path);
    const backend = createBackend();
    backend.flag.stepsRunOnTurns = true;
    // `first` completed before task IDs were journaled; `second` started as a sub-agent.
    // A workflow that does not require schemas runs its steps markdown-only.
    const firstSpec = { id: "first", prompt: "First", markdownOnly: true };
    const secondSpec = { id: "second", prompt: "Second", markdownOnly: true };
    await store.recordStepCompleted(RUN_ID, {
      stepId: "first",
      inputHash: hashWorkflowStepInput("first", firstSpec),
      result: { taskId: "task_legacy", reportMarkdown: "report of first" },
      startedAt: "2026-12-15T00:00:00.100Z",
      completedAt: "2026-12-15T00:00:00.200Z",
    });
    await store.recordStepStarted(RUN_ID, {
      stepId: "second",
      inputHash: hashWorkflowStepInput("second", secondSpec),
      taskId: "task_old",
      startedAt: "2026-12-15T00:00:00.300Z",
    });
    backend.tasks.set("task_old", "done-second");

    await expect(createRunner(store, backend).run(RUN_ID)).resolves.toEqual({
      reportMarkdown: "report of first / report of done-second / report of third",
    });
    // Only the new step follows the flag.
    expect(backend.counts).toEqual({ tasksCreated: 0, turnsCreated: 1 });
    expect(backend.waitedOn).toEqual(["task_old", "wst_turn1"]);
  });

  // A turn carries no plan file yet (PR 7), so the plan result comes only from a sub-agent.
  test("a plan step runs as a sub-agent with the flag on, and returns its plan file", async () => {
    using tmp = new DisposableTempDir("workflow-step-turns-plan");
    const store = await createStore(
      tmp.path,
      `export default function workflow({ agent }) {
  const plan = agent("Plan it", { id: "plan", agentId: "plan" });
  return { reportMarkdown: plan.planFilePath };
}
`
    );
    const backend = createBackend();
    backend.flag.stepsRunOnTurns = true;

    await expect(createRunner(store, backend).run(RUN_ID)).resolves.toEqual({
      reportMarkdown: "/plans/task_1.md",
    });
    expect(backend.counts).toEqual({ tasksCreated: 1, turnsCreated: 0 });
  });
});
