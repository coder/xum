/* eslint-disable @typescript-eslint/no-unsafe-assignment -- expect.stringContaining returns `any` in bun:test types */
import { describe, it, expect, mock } from "bun:test";
import type { ToolExecutionOptions } from "ai";

import { createTaskStopTool } from "./task_stop";
import { TestTempDir, createFakeWorkspaceTurnManager, createTestToolConfig } from "./testHelpers";
import type { TaskService } from "@/node/services/taskService";
import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { Err, Ok, type Result } from "@/common/types/result";

const mockToolCallOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "test-call-id",
  messages: [],
  context: undefined,
};

describe("task_stop tool", () => {
  it("returns not_found when the task does not exist", async () => {
    using tempDir = new TestTempDir("test-task-terminate-not-found");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const taskService = {
      listActiveDescendantAgentTaskIds: mock(() => ["child-task"]),
      stopDescendantAgentTask: mock(
        (): Promise<Result<{ stoppedTaskIds: string[] }, string>> =>
          Promise.resolve(Err("Task not found"))
      ),
    } as unknown as TaskService;

    const tool = createTaskStopTool({ ...baseConfig, taskService });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["missing-task"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [{ status: "not_found", taskId: "missing-task" }],
    });
  });

  it("returns invalid_scope when the task is outside the workspace scope", async () => {
    using tempDir = new TestTempDir("test-task-terminate-invalid-scope");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const taskService = {
      listActiveDescendantAgentTaskIds: mock(() => ["child-task"]),
      stopDescendantAgentTask: mock(
        (): Promise<Result<{ stoppedTaskIds: string[] }, string>> =>
          Promise.resolve(Err("Task is not a descendant of this workspace"))
      ),
    } as unknown as TaskService;

    const tool = createTaskStopTool({ ...baseConfig, taskService });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["other-task"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [{ status: "invalid_scope", taskId: "other-task" }],
    });
  });

  it("reports aggregated cleanup failures as error, not invalid_scope", async () => {
    using tempDir = new TestTempDir("test-task-terminate-cleanup-error");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });
    const cleanupError =
      "Timed out stopping task stream (child-task); " +
      "Skipped removing task workspace (parent-task): a descendant task workspace was not removed";

    const taskService = {
      stopDescendantAgentTask: mock(
        (): Promise<Result<{ stoppedTaskIds: string[] }, string>> =>
          Promise.resolve(Err(cleanupError))
      ),
      listActiveDescendantAgentTaskIds: mock(() => []),
    } as unknown as TaskService;

    const tool = createTaskStopTool({ ...baseConfig, taskService });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["parent-task"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [{ status: "error", taskId: "parent-task", error: cleanupError }],
    });
  });

  it("returns terminated with stoppedTaskIds on success", async () => {
    using tempDir = new TestTempDir("test-task-terminate-ok");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const taskService = {
      stopDescendantAgentTask: mock(
        (): Promise<Result<{ stoppedTaskIds: string[] }, string>> =>
          Promise.resolve(Ok({ stoppedTaskIds: ["child-task", "parent-task"] }))
      ),
    } as unknown as TaskService;

    const tool = createTaskStopTool({ ...baseConfig, taskService });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["parent-task"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [
        {
          status: "stopped",
          taskId: "parent-task",
          stoppedTaskIds: ["child-task", "parent-task"],
        },
      ],
    });
  });

  it("returns an interrupted error promptly while completed task IDs still resolve", async () => {
    using tempDir = new TestTempDir("test-task-terminate-abort");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });
    const controller = new AbortController();

    const taskService = {
      stopDescendantAgentTask: mock(
        (
          _workspaceId: string,
          taskId: string
        ): Promise<Result<{ stoppedTaskIds: string[] }, string>> => {
          if (taskId === "stuck-task") {
            return new Promise(() => undefined);
          }
          return Promise.resolve(Ok({ stoppedTaskIds: [taskId] }));
        }
      ),
    } as unknown as TaskService;
    const tool = createTaskStopTool({ ...baseConfig, taskService });

    const resultPromise = Promise.resolve(
      tool.execute!(
        { task_ids: ["stuck-task", "finished-task"] },
        { ...mockToolCallOptions, abortSignal: controller.signal }
      )
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();

    expect(await resultPromise).toEqual({
      results: [
        {
          status: "error",
          taskId: "stuck-task",
          error: "Termination interrupted; cleanup continues in the background",
        },
        {
          status: "stopped",
          taskId: "finished-task",
          stoppedTaskIds: ["finished-task"],
        },
      ],
    });
  });

  it("interrupts a workspace turn without deleting the workspace", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workspace-turn");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const interruptWorkspaceTurn = mock(
      (): Promise<Result<{ workspaceId: string }, string>> =>
        Promise.resolve(Ok({ workspaceId: "child-workspace" }))
    );
    const taskService = {
      stopDescendantAgentTask: mock(() => {
        throw new Error("workspace turn IDs must not reach agent task termination");
      }),
    } as unknown as TaskService;
    const workspaceTurnManager = createFakeWorkspaceTurnManager({ interruptWorkspaceTurn });

    const tool = createTaskStopTool({ ...baseConfig, taskService, workspaceTurnManager });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wst_turn"] }, mockToolCallOptions)
    );

    expect(interruptWorkspaceTurn).toHaveBeenCalledWith("root-workspace", "wst_turn");
    expect(result).toEqual({
      results: [
        {
          status: "stopped",
          taskId: "wst_turn",
          note: "Workspace turn stopped. The workspace is preserved for future messages.",
        },
      ],
    });
  });

  it("reports a workspace turn handle owned by another workspace as invalid_scope", async () => {
    using tempDir = new TestTempDir("test-task-terminate-foreign-workspace-turn");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    // WorkspaceTurnManager.interruptWorkspaceTurn resolves handles only in the caller's own
    // ownership store; a handle another workspace owns is indistinguishable from a missing one.
    const interruptWorkspaceTurn = mock(
      (): Promise<Result<{ workspaceId: string }, string>> =>
        Promise.resolve(Err("Workspace turn not found or out of scope"))
    );
    const taskService = {
      stopDescendantAgentTask: mock(() => {
        throw new Error("workspace turn IDs must not reach agent task termination");
      }),
    } as unknown as TaskService;
    const workspaceTurnManager = createFakeWorkspaceTurnManager({ interruptWorkspaceTurn });

    const tool = createTaskStopTool({ ...baseConfig, taskService, workspaceTurnManager });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wst_foreign"] }, mockToolCallOptions)
    );

    expect(interruptWorkspaceTurn).toHaveBeenCalledWith("root-workspace", "wst_foreign");
    expect(result).toEqual({
      results: [{ status: "invalid_scope", taskId: "wst_foreign" }],
    });
  });

  const buildWorkflowRun = (status: string) => ({
    id: "wfr_run_1",
    workspaceId: "root-workspace",
    workflow: {
      name: "deep-research",
      description: "Deep research",
      scope: "built-in" as const,
      executable: true,
    },
    source: "export default function workflow() { return null; }",
    sourceHash: "sha256:test",
    args: {},
    status,
    createdAt: "2026-05-29T00:00:00.000Z",
    updatedAt: "2026-05-29T00:00:01.000Z",
    events: [],
    steps: [],
  });

  it("interrupts a workflow run and reports it as resumable", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const getRun = mock(() => Promise.resolve(buildWorkflowRun("running")));
    const interruptRun = mock(() => Promise.resolve(buildWorkflowRun("interrupted")));
    const taskService = {
      stopDescendantAgentTask: mock(() => {
        throw new Error("workflow IDs must not reach agent task termination");
      }),
    } as unknown as TaskService;

    const tool = createTaskStopTool({
      ...baseConfig,
      taskService,
      workflowService: {
        getRun,
        interruptRun,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(getRun).toHaveBeenCalledWith({ workspaceId: "root-workspace", runId: "wfr_run_1" });
    expect(interruptRun).toHaveBeenCalledWith({
      workspaceId: "root-workspace",
      runId: "wfr_run_1",
    });
    expect(result).toEqual({
      results: [
        {
          status: "stopped",
          taskId: "wfr_run_1",
          note: expect.stringContaining("workflow_resume"),
        },
      ],
    });
  });

  it("does not start termination when the signal is already aborted", async () => {
    using tempDir = new TestTempDir("test-task-terminate-preaborted");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });
    const controller = new AbortController();
    controller.abort();

    const stopDescendantAgentTask = mock(
      (): Promise<Result<{ stoppedTaskIds: string[] }, string>> =>
        Promise.resolve(Ok({ stoppedTaskIds: ["child-task"] }))
    );
    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: { stopDescendantAgentTask } as unknown as TaskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        { task_ids: ["child-task"] },
        { ...mockToolCallOptions, abortSignal: controller.signal }
      )
    );

    expect(stopDescendantAgentTask).not.toHaveBeenCalled();
    expect(result).toEqual({
      results: [
        {
          status: "error",
          taskId: "child-task",
          error: "Termination interrupted before it started",
        },
      ],
    });
  });

  it("returns a per-task error when a workflow branch throws", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-throws");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
      workflowService: {
        getRun: mock(() => Promise.reject(new Error("workflow lookup failed"))),
        interruptRun: mock(() => Promise.reject(new Error("unused"))),
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [{ status: "error", taskId: "wfr_run_1", error: "workflow lookup failed" }],
    });
  });

  it("treats interrupting an already-interrupted workflow run as idempotent success", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-idempotent");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const interruptRun = mock(() => Promise.reject(new Error("must not re-interrupt")));
    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
      workflowService: {
        getRun: mock(() => Promise.resolve(buildWorkflowRun("interrupted"))),
        interruptRun,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(interruptRun).not.toHaveBeenCalled();
    expect(result).toEqual({
      results: [
        {
          status: "already_inactive",
          taskId: "wfr_run_1",
        },
      ],
    });
  });

  it("rejects interrupting terminal workflow runs", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-terminal");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const interruptRun = mock(() => Promise.reject(new Error("must not interrupt terminal runs")));
    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
      workflowService: {
        getRun: mock(() => Promise.resolve(buildWorkflowRun("completed"))),
        interruptRun,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(interruptRun).not.toHaveBeenCalled();
    expect(result).toEqual({
      results: [
        {
          status: "error",
          taskId: "wfr_run_1",
          error: expect.stringContaining("already completed"),
        },
      ],
    });
  });

  // A failed run keeps its running agents for a resume, so Stop must reach them.
  it("stops the agents of a failed workflow run", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-failed");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const interruptRun = mock(() => Promise.resolve(buildWorkflowRun("failed")));
    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
      workflowService: {
        getRun: mock(() => Promise.resolve(buildWorkflowRun("failed"))),
        interruptRun,
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(interruptRun).toHaveBeenCalledWith({
      workspaceId: "root-workspace",
      runId: "wfr_run_1",
    });
    expect(result).toEqual({
      results: [{ status: "stopped", taskId: "wfr_run_1", note: expect.any(String) }],
    });
  });

  it("reports workflow runs outside this workspace as not found", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-not-found");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
      workflowService: {
        getRun: mock(() => Promise.resolve(null)),
        interruptRun: mock(() => Promise.reject(new Error("unused"))),
      },
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_other_workspace"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [{ status: "not_found", taskId: "wfr_other_workspace" }],
    });
  });

  it("errors when workflow interrupts are requested without workflow support", async () => {
    using tempDir = new TestTempDir("test-task-terminate-workflow-no-service");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" });

    const tool = createTaskStopTool({
      ...baseConfig,
      taskService: {} as unknown as TaskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!({ task_ids: ["wfr_run_1"] }, mockToolCallOptions)
    );

    expect(result).toEqual({
      results: [
        {
          status: "error",
          taskId: "wfr_run_1",
          error: expect.stringContaining("Workflow service not available"),
        },
      ],
    });
  });

  describe("durable watchers", () => {
    function watchersConfig(tempDir: TestTempDir, names: string[]) {
      const stop = mock((_workspaceId: string, name: string) =>
        Promise.resolve(names.includes(name))
      );
      const list = mock((_workspaceId: string) =>
        Promise.resolve(names.map((name) => ({ name, status: { generation: 3 } })))
      );
      const watchers = { stop, arm: mock(), list } as unknown as NonNullable<
        ToolConfiguration["watchers"]
      >;
      return {
        stop,
        config: {
          ...createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" }),
          taskService: {} as unknown as TaskService,
          watchers,
        },
      };
    }

    it("ends a watcher by its watch: task id and reports an unknown name as not_found", async () => {
      using tempDir = new TestTempDir("test-task-stop-watcher");
      const { stop, config } = watchersConfig(tempDir, ["ci"]);

      const result: unknown = await Promise.resolve(
        createTaskStopTool(config).execute!(
          { task_ids: ["watch:ci", "watch:gone"] },
          mockToolCallOptions
        )
      );

      expect(stop.mock.calls).toEqual([
        ["root-workspace", "ci"],
        ["root-workspace", "gone"],
      ]);
      expect(result).toEqual({
        results: [
          { status: "stopped", taskId: "watch:ci", stoppedTaskIds: ["watch:ci"] },
          { status: "not_found", taskId: "watch:gone" },
        ],
      });
    });

    it("errors on a watch: task id where durable watchers are not available", async () => {
      using tempDir = new TestTempDir("test-task-stop-watcher-missing");
      const tool = createTaskStopTool({
        ...createTestToolConfig(tempDir.path, { workspaceId: "root-workspace" }),
        taskService: {} as unknown as TaskService,
      });

      const result: unknown = await Promise.resolve(
        tool.execute!({ task_ids: ["watch:ci"] }, mockToolCallOptions)
      );

      expect(result).toEqual({
        results: [
          {
            status: "error",
            taskId: "watch:ci",
            error: expect.stringContaining("Durable watchers are not available"),
          },
        ],
      });
    });

    it.each([
      {
        label: "ends the watcher, not just its process",
        watchers: ["ci"],
        proc: { status: "running", generation: 3 },
        stoppedTaskIds: ["bash:bash_7", "watch:ci"],
        watcherStopped: true,
      },
      {
        label: "still kills the run of a watcher that already ended",
        watchers: [],
        proc: { status: "running", generation: 3 },
        stoppedTaskIds: ["bash:bash_7"],
        watcherStopped: false,
      },
      {
        label: "of a run that already ended leaves the watcher armed again under its name",
        watchers: ["ci"],
        proc: { status: "killed", generation: 3 },
        stoppedTaskIds: ["bash:bash_7"],
        watcherStopped: false,
      },
      {
        label: "of an older generation leaves the current watcher running",
        watchers: ["ci"],
        proc: { status: "running", generation: 2 },
        stoppedTaskIds: ["bash:bash_7"],
        watcherStopped: false,
      },
    ])("stopping a watcher's run by its bash: id $label", async (row) => {
      using tempDir = new TestTempDir("test-task-stop-watcher-process");
      const { stop, config } = watchersConfig(tempDir, [...row.watchers]);
      const terminate = mock((_id: string) => Promise.resolve({ success: true as const }));
      const backgroundProcessManager = {
        getProcess: () =>
          Promise.resolve({
            id: "bash_7",
            workspaceId: "root-workspace",
            status: row.proc.status,
            watcher: { name: "ci", generation: row.proc.generation },
          }),
        terminate,
      } as unknown as NonNullable<ToolConfiguration["backgroundProcessManager"]>;

      const result = (await Promise.resolve(
        createTaskStopTool({ ...config, backgroundProcessManager }).execute!(
          { task_ids: ["bash:bash_7"] },
          mockToolCallOptions
        )
      )) as { results: Array<{ status: string; stoppedTaskIds?: string[] }> };

      expect(stop.mock.calls).toEqual(row.watcherStopped ? [["root-workspace", "ci"]] : []);
      expect(result.results[0]).toMatchObject({
        status: "stopped",
        stoppedTaskIds: row.stoppedTaskIds,
      });
      expect(terminate.mock.calls.map((call) => call[0])).toEqual(
        row.watcherStopped ? [] : ["bash_7"]
      );
    });
  });
});
