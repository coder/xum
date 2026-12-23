import { afterAll, describe, it, expect, mock } from "bun:test";
import { nodeClock } from "@/node/utils/hostClock";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import type { ParallelSlotWaitEvent, TaskCreatedEvent } from "@/common/types/stream";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";

import { tool } from "ai";
import { z } from "zod";

import {
  createTaskTool,
  markBuiltInTaskTool,
  isBuiltInTaskTool,
  TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR,
  parseTaskAiOverrides,
} from "./task";
import { TASK_REPORT_WITHHELD_MESSAGE } from "./taskReportProvenance";
import { createTaskAwaitTool } from "./task_await";
import {
  createFakeWorkspaceTurnManager,
  createTestToolConfig,
  mockToolCallOptions,
  TestTempDir,
  zodInputSchemaOf,
} from "./testHelpers";
import { Ok, Err } from "@/common/types/result";
import { KNOWN_MODELS } from "@/common/constants/knownModels";
import { TOOL_TEXT_PAGE_MAX_CHARS } from "@/common/constants/toolLimits";
import {
  ForegroundWaitBackgroundedError,
  TASK_CREATE_STOPPED_ERROR,
  type TaskService,
} from "@/node/services/taskService";

function expectQueuedOrRunningTaskToolResult(
  result: unknown,
  expected: { status: "queued" | "running"; taskId: string }
): void {
  expect(result).toBeTruthy();
  expect(typeof result).toBe("object");
  expect(result).not.toBeNull();

  const obj = result as Record<string, unknown>;
  expect(obj.status).toBe(expected.status);
  expect(obj.taskId).toBe(expected.taskId);
  expect(typeof obj.note).toBe("string");
}

function expectGroupedQueuedOrRunningTaskToolResult(
  result: unknown,
  expected: { status: "queued" | "running"; taskIds: string[] }
): void {
  expect(result).toBeTruthy();
  expect(typeof result).toBe("object");
  expect(result).not.toBeNull();

  const obj = result as Record<string, unknown>;
  expect(obj.status).toBe(expected.status);
  expect(obj.taskIds).toEqual(expected.taskIds);
  expect(obj.tasks).toMatchObject(
    expected.taskIds.map((taskId) => ({
      taskId,
      status: expected.status,
    }))
  );
  expect(typeof obj.note).toBe("string");
}

interface ReportPage {
  reportMarkdown: string;
  nextCharOffset?: number;
  note?: string;
}

// The task tool requires a TaskService up front, but workspace-turn launches never call it.
const unusedTaskService = {} as unknown as TaskService;

type CreateResult = Awaited<ReturnType<TaskService["create"]>>;

function spawnedChild(index: number): CreateResult {
  return Ok({ taskId: `child-task-${index + 1}`, kind: "agent", status: "running" });
}

async function waitUntil(condition: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The tool call's rejection reason, or undefined when it resolved. */
function rejectionOf(execution: unknown): Promise<unknown> {
  return Promise.resolve(execution).then(
    () => undefined,
    (error: unknown) => error
  );
}

/**
 * A TaskService.create mock whose calls stay pending until the test settles them. Once the test
 * settled one, later calls settle at once, so a caller that awaits each create before starting
 * the next cannot hang the test.
 */
function heldCreates(outcome: (index: number) => Promise<CreateResult>) {
  const held: Array<ReturnType<typeof Promise.withResolvers<CreateResult>>> = [];
  let released = false;
  const create = mock((): Promise<CreateResult> => {
    const index = held.length;
    const call = Promise.withResolvers<CreateResult>();
    held.push(call);
    if (released) call.resolve(outcome(index));
    return call.promise;
  });
  return {
    create,
    /** Settles the call at `index` if it was made, then lets the tool react. */
    async settle(index: number): Promise<void> {
      released = true;
      held[index]?.resolve(outcome(index));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

describe("task tool", () => {
  // Local children share the parent's directory; forked runtimes only see committed state.
  it.each([
    ["local", "share your working directory"],
    ["worktree", "commit changes the child must see"],
  ] as const)("gives %s runtimes their own visibility guidance", (runtime, guidance) => {
    using tempDir = new TestTempDir(`test-task-tool-${runtime}-description`);
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: runtime },
    });

    expect(tool.description).toContain(guidance);
  });

  it("adds the desktop delegation hint only when the built-in desktop agent is listed", () => {
    using tempDir = new TestTempDir("test-task-tool-desktop-hint");
    const agent = (
      id: string,
      scope: AgentDefinitionDescriptor["scope"] = "built-in"
    ): AgentDefinitionDescriptor => ({
      id,
      scope,
      name: id,
      description: `${id} agent`,
      uiSelectable: false,
      subagentRunnable: true,
    });
    const paragraphCount = (agents: AgentDefinitionDescriptor[]) => {
      const { description } = createTaskTool({
        ...createTestToolConfig(tempDir.path),
        availableSubagents: agents,
      });
      if (typeof description !== "string") throw new Error("expected a static description");
      return description.split("\n\n").length;
    };
    const base = paragraphCount([agent("explore")]);

    expect(paragraphCount([agent("explore"), agent("exec")])).toBe(base);
    expect(paragraphCount([agent("explore"), agent("desktop")])).toBe(base + 1);
    expect(paragraphCount([agent("explore"), agent("desktop", "project")])).toBe(base);
  });

  it("marks agents meant to run in the background without changing the run_in_background default", () => {
    using tempDir = new TestTempDir("test-task-tool-background-hint");
    const agent = (id: string, backgroundHint?: true): AgentDefinitionDescriptor => ({
      id,
      scope: "global",
      name: id,
      description: `${id} agent`,
      uiSelectable: false,
      subagentRunnable: true,
      ...(backgroundHint ? { backgroundHint } : {}),
    });
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      availableSubagents: [agent("ci-watcher", true), agent("reviewer")],
    });
    const lines = String(tool.description).split("\n");

    expect(lines).toContain(
      "- ci-watcher: ci-watcher agent [meant to run in the background (run_in_background=true)]"
    );
    expect(lines).toContain("- reviewer: reviewer agent");
    const parsed = zodInputSchemaOf(tool).parse({
      agentId: "ci-watcher",
      prompt: "watch",
      title: "CI watcher",
    }) as { run_in_background?: boolean | null };
    expect(parsed.run_in_background).toBe(false);
  });

  // The advertised inputSchema is the raw (strict) Zod schema. A `.strict()` schema that omits
  // `isolation` rejects the field outright, proving it never enters LLM context for that runtime.
  const parseWithIsolation = (tool: ReturnType<typeof createTaskTool>) =>
    zodInputSchemaOf(tool).safeParse({
      agentId: "explore",
      prompt: "look",
      title: "Look",
      isolation: "none",
    });

  // One owner for the runtime-dependent isolation contract: the schema accepts `isolation` and
  // the description documents it only on runtimes that can share the parent checkout.
  it.each([
    ["worktree", true],
    ["ssh", true],
    ["local", false],
    ["docker", false],
    ["devcontainer", false],
  ] as const)("offers isolation only on shareable runtimes (%s)", (runtime, shared) => {
    using tempDir = new TestTempDir(`test-task-tool-${runtime}-isolation`);
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: runtime },
    });

    expect(parseWithIsolation(tool).success).toBe(shared);
    if (shared) expect(tool.description).toContain('isolation: "none"');
    else expect(tool.description).not.toContain('isolation: "none"');
  });

  // Multi-project workspaces run through a runtime that derives every checkout from the task's own
  // name, so TaskService refuses isolation: "none" there (#4411); the tool must not offer it.
  it("omits the isolation parameter on worktree runtimes for multi-project workspaces", () => {
    using tempDir = new TestTempDir("test-task-tool-multi-project-isolation-schema");
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: "worktree" },
      projects: [
        { projectPath: "/repo/a", projectName: "a" },
        { projectPath: "/repo/b", projectName: "b" },
      ],
    });

    expect(parseWithIsolation(tool).success).toBe(false);
    expect(tool.description).not.toContain('isolation: "none"');
  });

  it("rejects unsupported workspace fork mode in the schema", () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-fork-schema");
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: "worktree" },
    });

    const parsed = zodInputSchemaOf(tool).safeParse({
      kind: "workspace",
      prompt: "summarize the fork",
      title: "Workspace fork",
      workspace: { mode: "fork" },
    });

    expect(parsed.success).toBe(false);
  });

  // Best-of and desktop on a workspace turn (unification PR 5): accepted for new workspaces, and
  // each remaining refusal names its reason.
  describe("the workspace-task schema", () => {
    const parse = (args: Record<string, unknown>) => {
      using tempDir = new TestTempDir("test-task-tool-workspace-schema");
      const tool = createTaskTool({
        ...createTestToolConfig(tempDir.path),
        xumEnv: { MUX_RUNTIME: "worktree" },
      });
      return zodInputSchemaOf(tool).safeParse({
        kind: "workspace",
        prompt: "find the bug",
        title: "Bug hunt",
        ...args,
      });
    };

    it.each([
      { n: 3 },
      { n: 3, workspace: { mode: "new" } },
      { n: 3, desktop: "isolated" },
      { desktop: "shared" },
      { desktop: "isolated" },
      { agentId: "desktop", n: 2, desktop: "isolated" },
    ])("accepts %j on a new workspace", (args) => {
      expect(parse(args).success).toBe(true);
    });

    it.each([
      [
        { n: 2, workspace: { mode: "existing", workspaceId: "ws" } },
        ["n"],
        "Best-of needs new workspaces: n candidates cannot share one existing workspace",
      ],
      [
        { n: 2, workspace: { mode: "new", branchName: "fix/bug" } },
        ["workspace", "branchName"],
        "Best-of candidates each need their own branch: omit workspace.branchName when n > 1",
      ],
      [
        { desktop: "shared", workspace: { mode: "existing", workspaceId: "ws" } },
        ["desktop"],
        'desktop needs workspace.mode "new": a created workspace borrows a shared desktop only for the turn that creates it',
      ],
      [
        { n: 2, desktop: "shared" },
        ["n"],
        'Shared desktop tasks cannot use n > 1. Request desktop: "isolated" for parallel GUI work.',
      ],
      [
        { agentId: "desktop", n: 2 },
        ["n"],
        'Shared desktop tasks cannot use n > 1. Request desktop: "isolated" for parallel GUI work.',
      ],
      [
        { subagent_type: "explore" },
        ["subagent_type"],
        "Workspace tasks do not accept subagent_type",
      ],
      [
        { workspace: { mode: "fork" } },
        ["workspace", "mode"],
        'workspace.mode="fork" is not supported for workspace tasks yet',
      ],
      [
        { workspace: { mode: "existing" } },
        ["workspace", "workspaceId"],
        "workspace.workspaceId is required when workspace.mode is existing",
      ],
    ] as const)("refuses %j at %j: %s", (args, issuePath, message) => {
      const parsed = parse(args);
      expect(parsed.success).toBe(false);
      const issues = parsed.error?.issues.map((issue) => ({
        path: issue.path,
        message: issue.message,
      }));
      expect(issues).toContainEqual({ path: [...issuePath], message });
    });
  });

  it("rejects sticky retention for full workspace tasks", () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-sticky-schema");
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: "worktree" },
    });

    const parsed = zodInputSchemaOf(tool).safeParse({
      kind: "workspace",
      prompt: "keep working",
      title: "Persistent workspace",
      sticky: true,
    });

    expect(parsed.success).toBe(false);
  });

  it("starts a background workspace turn without requiring a sub-agent id", async () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-turn");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const createWorkspaceTurn = mock(() =>
      Promise.resolve(
        Ok({
          taskId: "wst_child-turn",
          kind: "workspace_turn" as const,
          status: "running" as const,
          workspaceId: "child-workspace",
        })
      )
    );
    const create = mock(() => Err("sub-agent path should not be used"));
    const waitForWorkspaceTurn = mock(() =>
      Promise.resolve({
        taskId: "wst_child-turn",
        workspaceId: "child-workspace",
        updatedAt: "2026-06-19T00:00:00.000Z",
        reportMarkdown: "ignored",
      })
    );
    const taskService = {
      create,
    } as unknown as TaskService;
    const workspaceTurnManager = createFakeWorkspaceTurnManager({
      createWorkspaceTurn,
      waitForWorkspaceTurn,
    });

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_MODEL_STRING: "openai:gpt-4o-mini", MUX_THINKING_LEVEL: "high" },
      taskService,
      workspaceTurnManager,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          kind: "workspace",
          prompt: "summarize the repository",
          title: "Repository summary",
          run_in_background: true,
        },
        mockToolCallOptions
      )
    );

    expect(create).not.toHaveBeenCalled();
    expect(waitForWorkspaceTurn).not.toHaveBeenCalled();
    expect(createWorkspaceTurn).toHaveBeenCalledTimes(1);
    const createWorkspaceTurnCall = createWorkspaceTurn.mock.calls[0] as unknown[];
    expect(createWorkspaceTurnCall[0]).toMatchObject({
      ownerWorkspaceId: "parent-workspace",
      prompt: "summarize the repository",
      title: "Repository summary",
      parentRuntimeAiSettings: { modelString: "openai:gpt-4o-mini", thinkingLevel: "high" },
      workspace: { mode: "new" },
    });
    expect(result).toMatchObject({
      status: "running",
      taskId: "wst_child-turn",
      workspaceId: "child-workspace",
      handleKind: "workspace_turn",
    });
  });

  it("forwards agentId to createWorkspaceTurn for workspace kind", async () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-turn-agent-id");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const createWorkspaceTurn = mock(() =>
      Promise.resolve(
        Ok({
          taskId: "wst_child-turn",
          kind: "workspace_turn" as const,
          status: "running" as const,
          workspaceId: "child-workspace",
        })
      )
    );
    const workspaceTurnManager = createFakeWorkspaceTurnManager({ createWorkspaceTurn });
    const tool = createTaskTool({
      ...baseConfig,
      taskService: unusedTaskService,
      workspaceTurnManager,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          kind: "workspace",
          agentId: "plan",
          prompt: "plan a small change",
          title: "Plan dogfood",
          run_in_background: true,
        },
        mockToolCallOptions
      )
    );

    expect(createWorkspaceTurn).toHaveBeenCalledTimes(1);
    const createWorkspaceTurnCall = createWorkspaceTurn.mock.calls[0] as unknown[];
    expect(createWorkspaceTurnCall[0]).toMatchObject({
      ownerWorkspaceId: "parent-workspace",
      agentId: "plan",
      prompt: "plan a small change",
      workspace: { mode: "new" },
    });
    expect(result).toMatchObject({
      status: "running",
      taskId: "wst_child-turn",
      workspaceId: "child-workspace",
      handleKind: "workspace_turn",
    });
  });

  it("creates a workspace turn that waits over the parallel limit and forwards its isolation", async () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-turn-isolation");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const createWorkspaceTurnWhenSlotFree = mock(() =>
      Promise.resolve(
        Ok({
          taskId: "wst_child-turn",
          kind: "workspace_turn" as const,
          status: "running" as const,
          workspaceId: "child-workspace",
        })
      )
    );
    const createWorkspaceTurn = mock(() => Promise.resolve(Err("refused over the limit")));
    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_RUNTIME: "worktree" },
      taskService: unusedTaskService,
      workspaceTurnManager: createFakeWorkspaceTurnManager({
        createWorkspaceTurn,
        createWorkspaceTurnWhenSlotFree,
      }),
    });
    const abort = new AbortController();

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          kind: "workspace",
          isolation: "none",
          prompt: "read the draft",
          title: "Reader",
          run_in_background: true,
        },
        { ...mockToolCallOptions, abortSignal: abort.signal }
      )
    );

    expect(createWorkspaceTurn).not.toHaveBeenCalled();
    expect(createWorkspaceTurnWhenSlotFree.mock.calls[0] as unknown[]).toMatchObject([
      { isolation: "none", abortSignal: abort.signal, workspace: { mode: "new" } },
    ]);
    expect(result).toMatchObject({ status: "running", taskId: "wst_child-turn" });
  });

  describe("a workspace call that waits for a parallel slot", () => {
    type SlotWaitEnd = Awaited<ReturnType<WorkspaceTurnManager["createWorkspaceTurnWhenSlotFree"]>>;
    const tempDir = new TestTempDir("test-task-tool-parallel-slot-wait");
    afterAll(() => tempDir[Symbol.dispose]());
    const createdTurn: SlotWaitEnd = Ok({
      taskId: "wst_child-turn",
      kind: "workspace_turn" as const,
      status: "running" as const,
      workspaceId: "child-workspace",
    });
    /** A manager that puts the call at these places in line, then ends the wait with `end`. */
    function waitingManager(places: number[], end: SlotWaitEnd) {
      return createFakeWorkspaceTurnManager({
        createWorkspaceTurnWhenSlotFree: (args) => {
          for (const place of places) args.onSlotWait?.({ place, running: 4, maxParallel: 4 });
          return Promise.resolve(end);
        },
      });
    }
    function run(places: number[], end: SlotWaitEnd) {
      const events: ParallelSlotWaitEvent[] = [];
      const tool = createTaskTool({
        ...createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" }),
        taskService: unusedTaskService,
        workspaceTurnManager: waitingManager(places, end),
        emitChatEvent: (event) => {
          if (event.type === "parallel-slot-wait") events.push(event);
        },
      });
      const result = Promise.resolve(
        tool.execute!(
          { kind: "workspace", prompt: "read the draft", title: "Reader", run_in_background: true },
          mockToolCallOptions
        )
      );
      return { result, events };
    }
    const waitsOf = (events: ParallelSlotWaitEvent[]) =>
      events.map((event) => [event.toolCallId, event.wait?.place ?? null]);

    it("shows its card each place in line, then clears it once the turn starts", async () => {
      const { result, events } = run([2, 1], createdTurn);

      expect(await result).toMatchObject({ status: "running", taskId: "wst_child-turn" });
      expect(waitsOf(events)).toEqual([
        ["test-call-id", 2],
        ["test-call-id", 1],
        ["test-call-id", null],
      ]);
      expect(events[0]?.wait).toEqual({ place: 2, running: 4, maxParallel: 4 });
    });

    it("clears its card when the wait ends without a turn", async () => {
      const { result, events } = run([1], Err("interrupted while waiting for a parallel slot"));

      expect(await result.catch((thrown: unknown) => String(thrown))).toContain(
        "interrupted while waiting"
      );
      expect(waitsOf(events)).toEqual([
        ["test-call-id", 1],
        ["test-call-id", null],
      ]);
    });

    it("sends a call that starts at once no wait", async () => {
      const { result, events } = run([], createdTurn);

      await result;
      expect(events).toEqual([]);
    });
  });

  it.each([
    { isolation: "fork", workspace: { mode: "existing", workspaceId: "child-workspace" } },
    { isolation: "none", workspace: { branchName: "feature" } },
    { isolation: "none", workspace: { trunkBranch: "main" } },
  ])("refuses workspace isolation that cannot apply: %j", (args) => {
    using tempDir = new TestTempDir("test-task-tool-workspace-isolation-schema");
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      xumEnv: { MUX_RUNTIME: "worktree" },
    });

    const parsed = zodInputSchemaOf(tool).safeParse({
      kind: "workspace",
      prompt: "read the draft",
      title: "Reader",
      ...args,
    });

    expect(parsed.success).toBe(false);
  });

  it("forwards workspace turn queue dispatch mode", async () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-turn-queue-mode");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const createWorkspaceTurn = mock(() =>
      Promise.resolve(
        Ok({
          taskId: "wst_child-turn",
          kind: "workspace_turn" as const,
          status: "queued" as const,
          workspaceId: "child-workspace",
        })
      )
    );
    const workspaceTurnManager = createFakeWorkspaceTurnManager({ createWorkspaceTurn });
    const tool = createTaskTool({
      ...baseConfig,
      taskService: unusedTaskService,
      workspaceTurnManager,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          kind: "workspace",
          prompt: "follow up",
          title: "Follow-up",
          run_in_background: true,
          workspace: {
            mode: "existing",
            workspaceId: "child-workspace",
            queueDispatchMode: "turn-end",
          },
        },
        mockToolCallOptions
      )
    );

    expect(createWorkspaceTurn).toHaveBeenCalledTimes(1);
    const createWorkspaceTurnCall = createWorkspaceTurn.mock.calls[0] as unknown[];
    expect(createWorkspaceTurnCall[0]).toMatchObject({
      ownerWorkspaceId: "parent-workspace",
      workspace: {
        mode: "existing",
        workspaceId: "child-workspace",
        queueDispatchMode: "turn-end",
      },
    });
    expect(result).toMatchObject({
      status: "queued",
      taskId: "wst_child-turn",
      workspaceId: "child-workspace",
      handleKind: "workspace_turn",
    });
  });

  it("announces the possibly superseded handle only when createWorkspaceTurn reports one", async () => {
    using tempDir = new TestTempDir("test-task-tool-workspace-turn-supersede-note");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const executeFollowUp = async (maySupersedeTaskId?: string): Promise<{ note?: string }> => {
      const createWorkspaceTurn = mock(() =>
        Promise.resolve(
          Ok({
            taskId: "wst_follow_up",
            kind: "workspace_turn" as const,
            status: "queued" as const,
            workspaceId: "child-workspace",
            ...(maySupersedeTaskId != null ? { maySupersedeTaskId } : {}),
          })
        )
      );
      const workspaceTurnManager = createFakeWorkspaceTurnManager({ createWorkspaceTurn });
      const tool = createTaskTool({
        ...baseConfig,
        taskService: unusedTaskService,
        workspaceTurnManager,
      });
      return (await Promise.resolve(
        tool.execute!(
          {
            kind: "workspace",
            prompt: "follow up",
            title: "Follow-up",
            run_in_background: true,
            workspace: { mode: "existing", workspaceId: "child-workspace" },
          },
          mockToolCallOptions
        )
      )) as { note?: string };
    };

    // Assert on the superseded handle id, not the note prose.
    const announced = await executeFollowUp("wst_previous_turn");
    expect(announced.note).toContain("wst_previous_turn");

    const silent = await executeFollowUp();
    expect(silent.note ?? "").not.toContain("wst_previous_turn");
  });

  it("carries the superseded handle id into foreground completed results", async () => {
    // The old handle's wake is suppressed, so a foreground completion is the
    // owner's only notification that its previously tracked handle settled.
    using tempDir = new TestTempDir("test-task-tool-workspace-turn-supersede-completed");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const executeForegroundFollowUp = async (
      maySupersedeTaskId?: string,
      reportMarkdown = "done"
    ): Promise<ReportPage & { status?: string }> => {
      const createWorkspaceTurn = mock(() =>
        Promise.resolve(
          Ok({
            taskId: "wst_follow_up",
            kind: "workspace_turn" as const,
            status: "queued" as const,
            workspaceId: "child-workspace",
            ...(maySupersedeTaskId != null ? { maySupersedeTaskId } : {}),
          })
        )
      );
      const waitForWorkspaceTurn = mock(() =>
        Promise.resolve({
          taskId: "wst_follow_up",
          workspaceId: "child-workspace",
          updatedAt: "2026-08-11T00:00:00.000Z",
          reportMarkdown,
        })
      );
      const workspaceTurnManager = createFakeWorkspaceTurnManager({
        createWorkspaceTurn,
        waitForWorkspaceTurn,
      });
      const tool = createTaskTool({
        ...baseConfig,
        taskService: unusedTaskService,
        workspaceTurnManager,
      });
      return (await Promise.resolve(
        tool.execute!(
          {
            kind: "workspace",
            prompt: "follow up",
            title: "Follow-up",
            run_in_background: false,
            workspace: { mode: "existing", workspaceId: "child-workspace" },
          },
          mockToolCallOptions
        )
      )) as ReportPage & { status?: string };
    };

    const announced = await executeForegroundFollowUp("wst_previous_turn");
    expect(announced.status).toBe("completed");
    expect(announced.note).toContain("wst_previous_turn");

    const silent = await executeForegroundFollowUp();
    expect(silent.status).toBe("completed");
    expect(silent.note ?? "").not.toContain("wst_previous_turn");

    // A long report comes as its first page; the note keeps the supersede text too.
    const paged = await executeForegroundFollowUp("wst_previous_turn", "x".repeat(60_000));
    expect(paged.reportMarkdown).toHaveLength(TOOL_TEXT_PAGE_MAX_CHARS);
    expect(paged.nextCharOffset).toBe(TOOL_TEXT_PAGE_MAX_CHARS);
    expect(paged.note).toContain("wst_previous_turn");
    expect(paged.note).toContain(
      `task_await(task_ids: ["wst_follow_up"], timeout_secs: 0, offset_chars: ${TOOL_TEXT_PAGE_MAX_CHARS})`
    );
  });

  it.each([
    { kind: "workspace", desktop: "shared", n: 2 },
    { kind: "workspace", agentId: "desktop", n: 2 },
    { agentId: "desktop", n: 2 },
    { agentId: "desktop", desktop: null, n: 2 },
    { agentId: "custom", desktop: "shared", n: 2 },
  ])("rejects invalid desktop delegation before creating any work: %j", async (args) => {
    using tempDir = new TestTempDir("test-desktop-task-refusal");
    const create = mock(() => Ok({ taskId: "unexpected", kind: "agent", status: "running" }));
    const createWorkspaceTurn = mock(() => Promise.resolve(Err("unexpected")));
    const baseConfig = createTestToolConfig(tempDir.path);
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create } as unknown as TaskService,
      workspaceTurnManager: createFakeWorkspaceTurnManager({ createWorkspaceTurn }),
    });
    await Promise.resolve(
      expect(
        tool.execute!({ ...args, prompt: "test", title: "Operator" }, mockToolCallOptions)
      ).rejects.toThrow("task tool input validation failed")
    );
    expect(create).not.toHaveBeenCalled();
    expect(createWorkspaceTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "preserves the resolved desktop in task results (background=%s)",
    async (background) => {
      using tempDir = new TestTempDir("test-desktop-task-target");
      const create = mock((_: { desktop?: string; isolation?: string }) =>
        Ok({
          taskId: "child",
          kind: "agent" as const,
          status: "running" as const,
          desktopOwnerWorkspaceId: "ancestor",
        })
      );
      const taskService = {
        create,
        waitForAgentReport: () => Promise.resolve({ reportMarkdown: "done" }),
      } as unknown as TaskService;
      const tool = createTaskTool({ ...createTestToolConfig(tempDir.path), taskService });
      const result: unknown = await tool.execute!(
        {
          agentId: "custom",
          desktop: "shared",
          isolation: "none",
          prompt: "test",
          title: "Operator",
          run_in_background: background,
        },
        mockToolCallOptions
      );
      expect(create.mock.calls[0]?.[0]).toMatchObject({ desktop: "shared", isolation: "none" });
      expect(result).toMatchObject({ desktopOwnerWorkspaceId: "ancestor" });
    }
  );

  it("allows explicitly isolated desktop groups", async () => {
    using tempDir = new TestTempDir("test-isolated-desktop-group");
    const create = mock(() =>
      Ok({ taskId: "child", kind: "agent" as const, status: "running" as const })
    );
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create } as unknown as TaskService,
    });
    await tool.execute!(
      {
        agentId: "desktop",
        desktop: "isolated",
        n: 2,
        prompt: "test",
        title: "Operator",
        run_in_background: true,
      },
      mockToolCallOptions
    );
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("forwards isolation to taskService.create", async () => {
    using tempDir = new TestTempDir("test-task-tool-isolation-passthrough");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock((_: { isolation?: unknown }) =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "running" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_RUNTIME: "worktree" },
      taskService,
    });

    await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "read-only look",
          title: "Child task",
          run_in_background: true,
          isolation: "none",
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]?.isolation).toBe("none");
  });

  it("omits isolation from taskService.create when not provided", async () => {
    using tempDir = new TestTempDir("test-task-tool-isolation-default");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock((_: { isolation?: unknown }) =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_RUNTIME: "worktree" },
      taskService,
    });

    await Promise.resolve(
      tool.execute!(
        { subagent_type: "explore", prompt: "do it", title: "Child task", run_in_background: true },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]?.isolation).toBeUndefined();
  });

  it("rejects removed sticky retention input before task creation", async () => {
    using tempDir = new TestTempDir("test-task-tool-sticky-rejected");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "running" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;
    const tool = createTaskTool({ ...baseConfig, taskService });

    const error: unknown = await Promise.resolve(
      tool.execute!(
        {
          agentId: "exec",
          prompt: "own the separate PR",
          title: "PR owner",
          run_in_background: true,
          sticky: true,
        },
        mockToolCallOptions
      )
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/sticky/i);
    expect(create).not.toHaveBeenCalled();
  });

  it("should return immediately when run_in_background is true", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_MODEL_STRING: "openai:gpt-4o-mini", MUX_THINKING_LEVEL: "high" },
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        { subagent_type: "explore", prompt: "do it", title: "Child task", run_in_background: true },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalled();
    expect(waitForAgentReport).not.toHaveBeenCalled();
    expectQueuedOrRunningTaskToolResult(result, { status: "queued", taskId: "child-task" });
  });

  it("passes parent MUX_MODEL_STRING/MUX_THINKING_LEVEL as a runtime fallback hint", async () => {
    using tempDir = new TestTempDir("test-task-tool-parent-ai-env");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(
      (_: {
        modelString?: unknown;
        thinkingLevel?: unknown;
        parentRuntimeAiSettings?: { modelString?: unknown; thinkingLevel?: unknown };
      }) => Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_MODEL_STRING: "openai:gpt-4o-mini", MUX_THINKING_LEVEL: "med" },
      taskService,
    });

    await Promise.resolve(
      tool.execute!(
        { subagent_type: "explore", prompt: "do it", title: "Child task", run_in_background: true },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(1);
    const createArgs = create.mock.calls[0]?.[0];
    expect(createArgs).toBeDefined();
    expect(createArgs?.modelString).toBeUndefined();
    expect(createArgs?.thinkingLevel).toBeUndefined();
    expect(createArgs?.parentRuntimeAiSettings).toEqual({
      modelString: "openai:gpt-4o-mini",
      thinkingLevel: "medium",
    });
  });

  it("forwards a model alias and named thinking override to taskService.create", async () => {
    using tempDir = new TestTempDir("test-task-tool-model-thinking-override");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(
      (_: {
        modelString?: unknown;
        thinkingLevel?: unknown;
        parentRuntimeAiSettings?: { modelString?: unknown; thinkingLevel?: unknown };
      }) => Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      xumEnv: { MUX_MODEL_STRING: "openai:gpt-4o-mini", MUX_THINKING_LEVEL: "low" },
      taskService,
    });

    await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Child task",
          run_in_background: true,
          // "sonnet" is an alias; the handler must resolve it like the UI does.
          model: "sonnet",
          thinking: "high",
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(1);
    const createArgs = create.mock.calls[0]?.[0];
    expect(createArgs?.modelString).toBe(KNOWN_MODELS.SONNET.id);
    expect(createArgs?.thinkingLevel).toBe("high");
    // Parent runtime hint is still forwarded so unspecified fields keep inheriting.
    expect(createArgs?.parentRuntimeAiSettings).toEqual({
      modelString: "openai:gpt-4o-mini",
      thinkingLevel: "low",
    });
  });

  it("forwards a models_list entry (canonical ID or alias + level) to both task kinds", async () => {
    using tempDir = new TestTempDir("test-task-tool-models-list-entry");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    // Shape of one models_list entry for a built-in; the handler must accept the
    // canonical ID and every alias and forward the normalized pair unchanged.
    const entry = { model: KNOWN_MODELS.SONNET.id, aliases: ["sonnet"], thinking: "low" };

    for (const model of [entry.model, ...entry.aliases]) {
      const create = mock((_: { modelString?: unknown; thinkingLevel?: unknown }) =>
        Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
      );
      const createWorkspaceTurn = mock((_: { modelString?: unknown; thinkingLevel?: unknown }) =>
        Promise.resolve(
          Ok({
            taskId: "wst_child-turn",
            kind: "workspace_turn" as const,
            status: "queued" as const,
            workspaceId: "child-workspace",
          })
        )
      );
      const tool = createTaskTool({
        ...baseConfig,
        taskService: { create } as unknown as TaskService,
        workspaceTurnManager: createFakeWorkspaceTurnManager({ createWorkspaceTurn }),
      });

      await Promise.resolve(
        tool.execute!(
          {
            agentId: "explore",
            prompt: "reply ok",
            title: "Echo",
            run_in_background: true,
            model,
            thinking: entry.thinking,
          },
          mockToolCallOptions
        )
      );
      await Promise.resolve(
        tool.execute!(
          {
            kind: "workspace",
            agentId: "explore",
            prompt: "reply ok",
            title: "Echo",
            run_in_background: true,
            workspace: { mode: "new" },
            model,
            thinking: entry.thinking,
          },
          mockToolCallOptions
        )
      );

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        modelString: entry.model,
        thinkingLevel: entry.thinking,
      });
      expect(createWorkspaceTurn).toHaveBeenCalledTimes(1);
      expect(createWorkspaceTurn.mock.calls[0]?.[0]).toMatchObject({
        modelString: entry.model,
        thinkingLevel: entry.thinking,
        workspace: { mode: "new" },
      });
    }
  });

  it("forwards a pstack -fast slug's speed, or an explicit speed, to both task kinds", async () => {
    using tempDir = new TestTempDir("test-task-tool-speed");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const opus = { model: "anthropic:claude-opus-5-5", aliases: [], thinkingLevels: [] };

    for (const [speedArgs, serviceTier] of [
      [{ model: "claude-opus-5-5-xhigh-fast" }, "priority"],
      [{ model: "claude-opus-5-5-xhigh-fast", speed: "standard" }, "default"],
      [{ speed: "fast" }, "priority"],
    ] as const) {
      const create = mock((_: { serviceTier?: unknown }) =>
        Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
      );
      const createWorkspaceTurn = mock((_: { serviceTier?: unknown }) =>
        Promise.resolve(
          Ok({
            taskId: "wst_child-turn",
            kind: "workspace_turn" as const,
            status: "queued" as const,
            workspaceId: "child-workspace",
          })
        )
      );
      const tool = createTaskTool({
        ...baseConfig,
        taskService: { create } as unknown as TaskService,
        workspaceTurnManager: createFakeWorkspaceTurnManager({ createWorkspaceTurn }),
        listAvailableModels: () => [opus],
      });
      const shared = { prompt: "reply ok", title: "Echo", run_in_background: true, ...speedArgs };

      await Promise.resolve(tool.execute!({ agentId: "explore", ...shared }, mockToolCallOptions));
      await Promise.resolve(
        tool.execute!(
          { kind: "workspace", workspace: { mode: "new" }, ...shared },
          mockToolCallOptions
        )
      );

      expect(create.mock.calls[0]?.[0]).toMatchObject({ serviceTier });
      expect(createWorkspaceTurn.mock.calls[0]?.[0]).toMatchObject({ serviceTier });
    }
  });

  it("forwards a numeric thinking override as a deferred index", async () => {
    using tempDir = new TestTempDir("test-task-tool-numeric-thinking");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock((_: { thinkingLevel?: unknown }) =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({ ...baseConfig, taskService });

    await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Child task",
          run_in_background: true,
          // Numeric indices stay deferred (resolved against the model in taskService).
          thinking: "2",
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(1);
    const createArgs = create.mock.calls[0]?.[0];
    expect(createArgs?.thinkingLevel).toBe(2);
  });

  it("rejects an invalid model override before spawning a task", async () => {
    using tempDir = new TestTempDir("test-task-tool-invalid-model");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const taskService = { create } as unknown as TaskService;

    const tool = createTaskTool({ ...baseConfig, taskService });

    let caught: unknown = null;
    try {
      await Promise.resolve(
        tool.execute!(
          {
            subagent_type: "explore",
            prompt: "do it",
            title: "Child task",
            run_in_background: true,
            model: "definitely-not-a-model",
          },
          mockToolCallOptions
        )
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toMatch(/invalid model/i);
    }
    expect(create).not.toHaveBeenCalled();
  });

  describe("<model>-<effort>[-fast] slugs (pstack routing)", () => {
    const opus = { model: KNOWN_MODELS.OPUS.id, aliases: ["opus"], thinkingLevels: [] };
    const grok = { model: KNOWN_MODELS.GROK_47.id, aliases: ["grok"], thinkingLevels: [] };

    it("maps a slug to its model, thinking and speed; explicit thinking and speed win", () => {
      const cases: Array<
        [{ model?: string; thinking?: string; speed?: "standard" | "fast" }, object]
      > = [
        [
          { model: "claude-opus-5-6-xhigh" },
          { modelString: KNOWN_MODELS.OPUS.id, thinkingLevel: "xhigh" },
        ],
        // `-fast` asks for Fast mode ("priority"), which the model factory maps per provider.
        [
          { model: "claude-opus-5-6-xhigh-fast" },
          { modelString: KNOWN_MODELS.OPUS.id, thinkingLevel: "xhigh", serviceTier: "priority" },
        ],
        [
          { model: "grok-4.7-xhigh-fast" },
          { modelString: KNOWN_MODELS.GROK_47.id, thinkingLevel: "xhigh", serviceTier: "priority" },
        ],
        [
          { model: "grok-4.7-fast" },
          { modelString: KNOWN_MODELS.GROK_47.id, serviceTier: "priority" },
        ],
        [{ model: "opus-max" }, { modelString: KNOWN_MODELS.OPUS.id, thinkingLevel: "max" }],
        // A valid provider:model keeps its literal meaning even if it ends in a level.
        [{ model: "openai:gpt-6-high" }, { modelString: "openai:gpt-6-high" }],
        [
          { model: "claude-opus-5-6-xhigh", thinking: "low" },
          { modelString: KNOWN_MODELS.OPUS.id, thinkingLevel: "low" },
        ],
        // Standard is the value the chat stores for Fast off, so it beats a slug's `-fast`.
        [
          { model: "claude-opus-5-6-xhigh-fast", speed: "standard" },
          { modelString: KNOWN_MODELS.OPUS.id, thinkingLevel: "xhigh", serviceTier: "default" },
        ],
        [
          { model: "claude-opus-5-6-fast", speed: "standard" },
          { modelString: KNOWN_MODELS.OPUS.id, serviceTier: "default" },
        ],
        [{ speed: "fast" }, { serviceTier: "priority" }],
      ];
      for (const [args, expected] of cases) {
        expect(parseTaskAiOverrides(args, () => [opus, grok])).toEqual(expected);
      }
    });

    it("rejects an unmappable or unconfigured slug with the configured models, before spawning", async () => {
      using tempDir = new TestTempDir("test-task-tool-slug-rejected");
      const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
      const create = mock(() =>
        Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
      );
      const tool = createTaskTool({
        ...baseConfig,
        taskService: { create } as unknown as TaskService,
        // xAI is not configured here, so the grok slug maps but cannot run.
        listAvailableModels: () => [opus],
      });

      for (const [model, reason] of [
        ["claude-opus-5-5-xhigh-fast", /unavailable model/],
        ["grok-4.7-xhigh-fast", /unavailable model/],
        ["nonexistent-model-xhigh", /invalid model/],
      ] as const) {
        const message = await Promise.resolve(
          tool.execute!(
            { agentId: "explore", prompt: "review", title: "Reviewer", model },
            mockToolCallOptions
          )
        ).then(
          () => "resolved",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
        expect(message).toMatch(reason);
        expect(message).toMatch(/Configured: opus \(see models_list\)/);
      }
      expect(create).not.toHaveBeenCalled();
    });
  });

  it("spawns best-of-n background tasks with shared grouping metadata", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-background");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const createArgs: Array<{
      bestOf?: { groupId: string; index: number; total: number };
    }> = [];
    let createCount = 0;
    const create = mock((args: { bestOf?: { groupId: string; index: number; total: number } }) => {
      createArgs.push(args);
      createCount += 1;
      return Ok({
        taskId: `child-task-${createCount}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: true,
          n: 3,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(3);
    expectGroupedQueuedOrRunningTaskToolResult(result, {
      status: "running",
      taskIds: ["child-task-1", "child-task-2", "child-task-3"],
    });

    const bestOfGroups = createArgs.map((args) => args.bestOf);
    expect(bestOfGroups).toHaveLength(3);
    expect(bestOfGroups[0]).toMatchObject({ index: 0, total: 3 });
    expect(bestOfGroups[1]).toMatchObject({ index: 1, total: 3 });
    expect(bestOfGroups[2]).toMatchObject({ index: 2, total: 3 });
    expect(typeof bestOfGroups[0]?.groupId).toBe("string");
    expect(bestOfGroups[0]?.groupId).toBe(bestOfGroups[1]?.groupId);
    expect(bestOfGroups[1]?.groupId).toBe(bestOfGroups[2]?.groupId);
  });

  // The task tool takes no result schema: the host would compile a model-written schema and check
  // the child's result against it in its event loop, which no cap kept bounded (Decision by Thomas
  // Kosiewski (GitHub ThomasK33), 2026-12-14, Option C). The strict input refuses the field before
  // any child exists; only `xum run --output-schema`, which the user writes, asks for a result.
  it("refuses output_schema before any child exists", async () => {
    using tempDir = new TestTempDir("test-task-tool-refuses-output-schema");
    const create = mock(() => spawnedChild(0));
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" }),
      taskService: { create } as unknown as TaskService,
    });

    const error = await rejectionOf(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "judge the change",
          title: "Judge",
          run_in_background: true,
          output_schema: { type: "object", properties: { verdict: { type: "string" } } },
        },
        mockToolCallOptions
      )
    );

    expect(error).toBeInstanceOf(Error);
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps grouped metadata when best-of task creation fails after only one candidate", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-single-partial-failure");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    let createCount = 0;
    const create = mock(() => {
      createCount += 1;
      if (createCount === 2) {
        return Err("workspace creation failed");
      }

      return Ok({
        taskId: `child-task-${createCount}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare two approaches",
          title: "Best of 2",
          run_in_background: false,
          n: 2,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(2);
    expect(waitForAgentReport).not.toHaveBeenCalled();
    expect(result).toBeTruthy();
    expect(typeof result).toBe("object");
    expect(result).not.toBeNull();

    const obj = result as Record<string, unknown>;
    expect(obj.status).toBe("running");
    expect(obj.taskIds).toEqual(["child-task-1"]);
    expect(obj.tasks).toMatchObject([{ taskId: "child-task-1", status: "running" }]);
    expect(typeof obj.note).toBe("string");
  });

  it("returns partial spawn metadata when best-of task creation fails mid-batch", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-partial-failure");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    let createCount = 0;
    const create = mock(() => {
      createCount += 1;
      if (createCount === 3) {
        return Err("workspace creation failed");
      }

      return Ok({
        taskId: `child-task-${createCount}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: false,
          n: 3,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(3);
    expect(waitForAgentReport).not.toHaveBeenCalled();
    expect(result).toBeTruthy();
    expect(typeof result).toBe("object");
    expect(result).not.toBeNull();

    const obj = result as Record<string, unknown>;
    expect(obj.status).toBe("running");
    expect(obj.taskIds).toEqual(["child-task-1", "child-task-2"]);
    expect(obj.tasks).toMatchObject([
      { taskId: "child-task-1", status: "running" },
      { taskId: "child-task-2", status: "running" },
    ]);
    expect(typeof obj.note).toBe("string");
  });

  it("starts every best-of create before any create settles and keeps launch order", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-concurrent-start");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const events: TaskCreatedEvent[] = [];
    const creates = heldCreates((index) => Promise.resolve(spawnedChild(index)));
    const tool = createTaskTool({
      ...baseConfig,
      emitChatEvent: (event) => {
        if (event.type === "task-created") events.push(event);
      },
      taskService: { create: creates.create } as unknown as TaskService,
    });

    const result = Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: true,
          n: 3,
        },
        mockToolCallOptions
      )
    );
    await waitUntil(() => creates.create.mock.calls.length === 3);
    const enteredBeforeAnySettled = creates.create.mock.calls.length;
    for (const index of [2, 1, 0]) await creates.settle(index);

    expect(enteredBeforeAnySettled).toBe(3);
    const taskIds = ["child-task-1", "child-task-2", "child-task-3"];
    expectGroupedQueuedOrRunningTaskToolResult(await result, { status: "running", taskIds });
    expect(events.map((event) => event.taskId)).toEqual(taskIds);
  });

  it("lists every spawned sibling when a middle create fails", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-middle-failure");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const create = mock((args: { bestOf?: { index: number } }) => {
      const index = args.bestOf?.index ?? 0;
      return index === 1 ? Err("workspace creation failed") : spawnedChild(index);
    });
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create, waitForAgentReport } as unknown as TaskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: false,
          n: 3,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(3);
    expect(waitForAgentReport).not.toHaveBeenCalled();
    expectGroupedQueuedOrRunningTaskToolResult(result, {
      status: "running",
      taskIds: ["child-task-1", "child-task-3"],
    });
    const note = (result as { note: string }).note;
    expect(note).toContain("2 of 3");
    expect(note).toContain("workspace creation failed");
  });

  it("throws Interrupted when the aborted call's later siblings are refused at their gate", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-aborted");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const controller = new AbortController();
    const create = mock((args: { bestOf?: { index: number }; abortSignal?: AbortSignal }) => {
      if (args.bestOf?.index === 0) {
        controller.abort();
        return spawnedChild(0);
      }
      return args.abortSignal?.aborted === true
        ? Err(TASK_CREATE_STOPPED_ERROR)
        : spawnedChild(args.bestOf?.index ?? 0);
    });
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create } as unknown as TaskService,
    });

    const error = await rejectionOf(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: true,
          n: 3,
        },
        { ...mockToolCallOptions, abortSignal: controller.signal }
      )
    );

    expect(create.mock.calls.map(([args]) => args.abortSignal)).toEqual([
      controller.signal,
      controller.signal,
      controller.signal,
    ]);
    expect(error).toMatchObject({ message: "Interrupted" });
  });

  it("throws Interrupted on an abort without waiting for the creates still in flight", async () => {
    // The parent's Stop cascade runs only after this call returns: waiting for the children's
    // first sends would let every admitted child reach its provider first.
    using tempDir = new TestTempDir("test-task-tool-best-of-abort-in-flight");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const controller = new AbortController();
    const creates = heldCreates((index) => Promise.resolve(spawnedChild(index)));
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create: creates.create } as unknown as TaskService,
    });

    const outcome = rejectionOf(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare two approaches",
          title: "Best of 2",
          run_in_background: true,
          n: 2,
        },
        { ...mockToolCallOptions, abortSignal: controller.signal }
      )
    );
    await waitUntil(() => creates.create.mock.calls.length === 2);
    controller.abort();
    const settledWhileCreatesHeld = await Promise.race([
      outcome,
      new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), 200)),
    ]);
    for (const index of [0, 1]) await creates.settle(index);

    expect(settledWhileCreatesHeld).toMatchObject({ message: "Interrupted" });
  });

  it("reports a stop refusal without an abort like any failed create", async () => {
    // A queued workspace-turn handle's task_stop latches the parent without stopping its turn.
    using tempDir = new TestTempDir("test-task-tool-best-of-latch-without-abort");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const create = mock((args: { bestOf?: { index: number } }) =>
      args.bestOf?.index === 0 ? spawnedChild(0) : Err(TASK_CREATE_STOPPED_ERROR)
    );
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create } as unknown as TaskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: true,
          n: 3,
        },
        mockToolCallOptions
      )
    );

    expectGroupedQueuedOrRunningTaskToolResult(result, {
      status: "running",
      taskIds: ["child-task-1"],
    });
    expect((result as { note: string }).note).toContain(TASK_CREATE_STOPPED_ERROR);
  });

  it("throws the first failure in launch order when no create spawns", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-no-spawn");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const firstFailure = new Error("first create threw");
    const creates = heldCreates((index) =>
      index === 0 ? Promise.reject(firstFailure) : Promise.resolve(Err(`create ${index} failed`))
    );
    const tool = createTaskTool({
      ...baseConfig,
      taskService: { create: creates.create } as unknown as TaskService,
    });

    let toolSettled = false;
    const outcome = rejectionOf(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: true,
          n: 3,
        },
        mockToolCallOptions
      )
    ).finally(() => {
      toolSettled = true;
    });
    await waitUntil(() => creates.create.mock.calls.length === 3);
    const enteredBeforeAnySettled = creates.create.mock.calls.length;
    // The launch-order first failure settles first; the tool must still wait for the others.
    const pendingAfterEachSettle: boolean[] = [];
    for (const index of [0, 2]) {
      await creates.settle(index);
      pendingAfterEachSettle.push(!toolSettled);
    }
    await creates.settle(1);

    expect(enteredBeforeAnySettled).toBe(3);
    expect(pendingAfterEachSettle).toEqual([true, true]);
    expect(await outcome).toBe(firstFailure);
  });

  it("returns one completed report per best-of task when run in foreground", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-foreground");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    let createCount = 0;
    const create = mock(() => {
      createCount += 1;
      return Ok({
        taskId: `child-task-${createCount}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const waitForAgentReport = mock((taskId: string) =>
      Promise.resolve({
        reportMarkdown: `report for ${taskId}`,
        title: `Report ${taskId}`,
      })
    );
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare two approaches",
          title: "Best of 2",
          run_in_background: false,
          n: 2,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(2);
    expect(waitForAgentReport).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      status: "completed",
      taskIds: ["child-task-1", "child-task-2"],
      reports: [
        {
          taskId: "child-task-1",
          reportMarkdown: "report for child-task-1",
          title: "Report child-task-1",
          agentId: "explore",
          agentType: "explore",
        },
        {
          taskId: "child-task-2",
          reportMarkdown: "report for child-task-2",
          title: "Report child-task-2",
          agentId: "explore",
          agentType: "explore",
        },
      ],
    });
  });

  it("returns the first page of a long foreground report and a task_await continuation", async () => {
    using tempDir = new TestTempDir("test-task-tool-foreground-report-pages");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const longReport = `${"a".repeat(TOOL_TEXT_PAGE_MAX_CHARS)}${"b".repeat(1_000)}`;
    const reports = new Map<string, string>();
    let createCount = 0;
    const taskService = {
      create: mock(() => {
        createCount += 1;
        const taskId = `child-task-${createCount}`;
        // The single task and the first best-of candidate write a long report.
        reports.set(taskId, createCount <= 2 ? longReport : "short report");
        return Ok({ taskId, kind: "agent" as const, status: "running" as const });
      }),
      waitForAgentReport: mock((taskId: string) =>
        Promise.resolve({ reportMarkdown: reports.get(taskId) ?? "" })
      ),
      listActiveDescendantAgentTaskIds: () => [],
      isDescendantAgentTask: () => Promise.resolve(true),
      getAgentTaskStatuses: () => new Map(),
      getAgentTaskStatus: () => "reported" as const,
    } as unknown as TaskService;
    const config = { ...baseConfig, taskService };
    const runTask = async (n: number) =>
      (await Promise.resolve(
        createTaskTool(config).execute!(
          { subagent_type: "explore", prompt: "p", title: "t", run_in_background: false, n },
          mockToolCallOptions
        )
      )) as ReportPage & { taskId?: string; reports?: Array<ReportPage & { taskId: string }> };
    const expectFirstPage = (page: ReportPage) => {
      expect(page.reportMarkdown).toBe("a".repeat(TOOL_TEXT_PAGE_MAX_CHARS));
      expect(page.nextCharOffset).toBe(TOOL_TEXT_PAGE_MAX_CHARS);
      expect(page.note).toContain(`timeout_secs: 0, offset_chars: ${TOOL_TEXT_PAGE_MAX_CHARS})`);
    };

    const single = await runTask(1);
    expectFirstPage(single);
    expect(single.note).toContain('task_await(task_ids: ["child-task-1"]');

    const group = await runTask(2);
    const [longCandidate, shortCandidate] = group.reports ?? [];
    expectFirstPage(longCandidate);
    expect(longCandidate.note).toContain('task_await(task_ids: ["child-task-2"]');
    expect(shortCandidate).toMatchObject({ reportMarkdown: "short report" });
    expect(shortCandidate.nextCharOffset).toBeUndefined();

    // The continuation the note names reads the rest of the report.
    const awaitResult = (await Promise.resolve(
      createTaskAwaitTool({ ...config, workspaceTurnManager: createFakeWorkspaceTurnManager() })
        .execute!(
        { task_ids: ["child-task-1"], timeout_secs: 0, offset_chars: single.nextCharOffset },
        mockToolCallOptions
      )
    )) as { results: ReportPage[] };
    expect(single.reportMarkdown + awaitResult.results[0].reportMarkdown).toBe(longReport);
  });

  it("prefers report-time AI settings over the launch snapshot in completed results", async () => {
    using tempDir = new TestTempDir("test-task-tool-report-time-settings");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    // Launch resolves plan-phase settings; the report arrives after a plan-to-exec
    // handoff rewrote the child's task settings.
    const create = mock(() =>
      Ok({
        taskId: "child-task",
        kind: "agent" as const,
        status: "running" as const,
        modelString: "openai:plan-model",
        thinkingLevel: "low" as const,
      })
    );
    const waitForAgentReport = mock(() =>
      Promise.resolve({
        reportMarkdown: "final report",
        model: "anthropic:exec-model",
        thinkingLevel: "high" as const,
      })
    );
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({ ...baseConfig, taskService });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "plan",
          prompt: "plan then implement",
          title: "Plan task",
          run_in_background: false,
        },
        mockToolCallOptions
      )
    );

    expect(result).toMatchObject({
      status: "completed",
      taskId: "child-task",
      modelString: "anthropic:exec-model",
      thinkingLevel: "high",
    });
  });

  it("preserves completed best-of reports when another foreground wait times out", async () => {
    using tempDir = new TestTempDir("test-task-tool-best-of-timeout-partial-complete");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    let createCount = 0;
    const create = mock(() => {
      createCount += 1;
      return Ok({
        taskId: `child-task-${createCount}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const waitForAgentReport = mock((taskId: string) => {
      if (taskId === "child-task-1") {
        return Promise.resolve({
          reportMarkdown: "report for child-task-1",
          title: "Report child-task-1",
        });
      }
      return Promise.reject(new Error("Timed out waiting for agent_report"));
    });
    const getAgentTaskStatus = mock((taskId: string) =>
      taskId === "child-task-3" ? ("queued" as const) : ("running" as const)
    );
    const taskService = {
      create,
      waitForAgentReport,
      getAgentTaskStatus,
    } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "compare three approaches",
          title: "Best of 3",
          run_in_background: false,
          n: 3,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledTimes(3);
    expect(waitForAgentReport).toHaveBeenCalledTimes(3);
    expect(getAgentTaskStatus).toHaveBeenCalledTimes(2);
    expect(result).toBeTruthy();
    expect(typeof result).toBe("object");
    expect(result).not.toBeNull();

    const obj = result as Record<string, unknown>;
    expect(obj.status).toBe("running");
    expect(obj.taskIds).toEqual(["child-task-1", "child-task-2", "child-task-3"]);
    expect(obj.tasks).toMatchObject([
      { taskId: "child-task-1", status: "completed" },
      { taskId: "child-task-2", status: "running" },
      { taskId: "child-task-3", status: "queued" },
    ]);
    expect(obj.reports).toMatchObject([
      {
        taskId: "child-task-1",
        reportMarkdown: "report for child-task-1",
        title: "Report child-task-1",
        agentId: "explore",
        agentType: "explore",
      },
    ]);
    expect(typeof obj.note).toBe("string");
  });

  it("should allow sub-agent workspaces to spawn nested tasks", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "child-workspace" });

    const create = mock(() =>
      Ok({ taskId: "grandchild-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      isSubagent: true,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Grandchild task",
          run_in_background: true,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        parentWorkspaceId: "child-workspace",
        kind: "agent",
        agentId: "explore",
        agentType: "explore",
      })
    );
    expectQueuedOrRunningTaskToolResult(result, { status: "queued", taskId: "grandchild-task" });
  });

  it("stamps task-created on the wall clock when the session clock trails it", async () => {
    // Chat events are record times: the renderer and history compare them with Date.now()
    // times, so they read the wall clock until #7282, whatever clock the session runs on.
    using tempDir = new TestTempDir("test-task-tool-wall-clock");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });
    const events: TaskCreatedEvent[] = [];
    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "running" as const })
    );
    const tool = createTaskTool({
      ...baseConfig,
      clock: { ...nodeClock, nowMs: () => 0 },
      emitChatEvent: (event) => {
        if (event.type === "task-created") events.push(event);
      },
      taskService: { create } as unknown as TaskService,
    });

    const before = Date.now();
    await Promise.resolve(
      tool.execute!(
        { subagent_type: "explore", prompt: "do it", title: "Child", run_in_background: true },
        mockToolCallOptions
      )
    );

    expect(events[0]?.timestamp).toBeGreaterThanOrEqual(before);
    expect(events[0]?.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it("should block and return report when run_in_background is false", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const events: TaskCreatedEvent[] = [];
    let didEmitTaskCreated = false;

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "running" as const })
    );
    const waitForAgentReport = mock(() => {
      // The main thing we care about: emit the UI-only taskId before we block waiting for the report.
      expect(didEmitTaskCreated).toBe(true);
      return Promise.resolve({
        reportMarkdown: "Hello from child",
        // A live report carries its provenance; this one is clean.
        carriesProjectSkillContent: false,
        title: "Result",
      });
    });
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      emitChatEvent: (event) => {
        if (event.type === "task-created") {
          didEmitTaskCreated = true;
          events.push(event);
        }
      },
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Child task",
          run_in_background: false,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalled();
    expect(waitForAgentReport).toHaveBeenCalledWith("child-task", expect.any(Object));

    expect(events).toHaveLength(1);
    const taskCreated = events[0];
    if (!taskCreated) {
      throw new Error("Expected a task-created event");
    }

    expect(taskCreated.type).toBe("task-created");

    const parentWorkspaceId = baseConfig.workspaceId;
    if (!parentWorkspaceId) {
      throw new Error("Expected baseConfig.workspaceId to be set");
    }
    expect(taskCreated.workspaceId).toBe(parentWorkspaceId);
    expect(taskCreated.toolCallId).toBe(mockToolCallOptions.toolCallId);
    expect(taskCreated.taskId).toBe("child-task");
    expect(typeof taskCreated.timestamp).toBe("number");
    expect(result).toEqual({
      status: "completed",
      taskId: "child-task",
      reportMarkdown: "Hello from child",
      title: "Result",
      agentId: "explore",
      agentType: "explore",
    });
  });

  it("should return taskId if foreground wait times out", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() =>
      Promise.reject(new Error("Timed out waiting for agent_report"))
    );
    const getAgentTaskStatus = mock(() => "running" as const);
    const taskService = {
      create,
      waitForAgentReport,
      getAgentTaskStatus,
    } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Child task",
          run_in_background: false,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalled();
    expect(waitForAgentReport).toHaveBeenCalledWith("child-task", expect.any(Object));
    expect(getAgentTaskStatus).toHaveBeenCalledWith("child-task");
    expectQueuedOrRunningTaskToolResult(result, { status: "running", taskId: "child-task" });
  });

  it("should return background result when foreground wait is backgrounded", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "queued" as const })
    );
    const waitForAgentReport = mock(() => Promise.reject(new ForegroundWaitBackgroundedError()));
    const getAgentTaskStatus = mock(() => "running" as const);
    const taskService = {
      create,
      waitForAgentReport,
      getAgentTaskStatus,
    } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    const result: unknown = await Promise.resolve(
      tool.execute!(
        {
          subagent_type: "explore",
          prompt: "do it",
          title: "Child task",
          run_in_background: false,
        },
        mockToolCallOptions
      )
    );

    expect(create).toHaveBeenCalled();
    expect(waitForAgentReport).toHaveBeenCalledWith(
      "child-task",
      expect.objectContaining({ backgroundOnMessageQueued: true })
    );
    expect(getAgentTaskStatus).toHaveBeenCalledWith("child-task");
    expectQueuedOrRunningTaskToolResult(result, { status: "running", taskId: "child-task" });
  });

  it("should throw when TaskService.create fails (e.g., depth limit)", async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() => Err("maxTaskNestingDepth exceeded"));
    const waitForAgentReport = mock(() => Promise.resolve({ reportMarkdown: "ignored" }));
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      taskService,
    });

    let caught: unknown = null;
    try {
      await Promise.resolve(
        tool.execute!(
          { subagent_type: "explore", prompt: "do it", title: "Child task" },
          mockToolCallOptions
        )
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toMatch(/maxTaskNestingDepth/i);
    }
  });

  it("should reject workspace turns while in plan agent", async () => {
    using tempDir = new TestTempDir("test-task-tool-plan-workspace");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const createWorkspaceTurn = mock(() =>
      Promise.resolve(
        Ok({
          taskId: "wst_child-turn",
          kind: "workspace_turn" as const,
          status: "running" as const,
          workspaceId: "child-workspace",
        })
      )
    );
    const workspaceTurnManager = createFakeWorkspaceTurnManager({ createWorkspaceTurn });

    const tool = createTaskTool({
      ...baseConfig,
      planFileOnly: true,
      taskService: unusedTaskService,
      workspaceTurnManager,
    });

    let caught: unknown = null;
    try {
      await Promise.resolve(
        tool.execute!(
          {
            kind: "workspace",
            prompt: "implement it",
            title: "Workspace turn",
            run_in_background: true,
          },
          mockToolCallOptions
        )
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toMatch(/plan agent/i);
    }
    expect(createWorkspaceTurn).not.toHaveBeenCalled();
  });

  it('should reject spawning "exec" tasks while in plan agent', async () => {
    using tempDir = new TestTempDir("test-task-tool");
    const baseConfig = createTestToolConfig(tempDir.path, { workspaceId: "parent-workspace" });

    const create = mock(() =>
      Ok({ taskId: "child-task", kind: "agent" as const, status: "running" as const })
    );
    const waitForAgentReport = mock(() =>
      Promise.resolve({
        reportMarkdown: "Hello from child",
        title: "Result",
      })
    );
    const taskService = { create, waitForAgentReport } as unknown as TaskService;

    const tool = createTaskTool({
      ...baseConfig,
      planFileOnly: true,
      taskService,
    });

    let caught: unknown = null;
    try {
      await Promise.resolve(
        tool.execute!(
          { subagent_type: "exec", prompt: "do it", title: "Child task" },
          mockToolCallOptions
        )
      );
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toMatch(/plan agent/i);
    }
    expect(create).not.toHaveBeenCalled();
    expect(waitForAgentReport).not.toHaveBeenCalled();
  });
});

describe("built-in task marker", () => {
  function makeTool() {
    return tool({
      description: "task",
      inputSchema: z.object({ prompt: z.string() }),
      execute: () => Promise.resolve("ok"),
    });
  }

  it("marks and recognizes the built-in task tool", () => {
    const t = makeTool();
    expect(isBuiltInTaskTool(t)).toBe(false);
    markBuiltInTaskTool(t);
    expect(isBuiltInTaskTool(t)).toBe(true);
  });
});

describe("task tool project skill content sink", () => {
  const spawnArgs = {
    agentId: "explore",
    prompt: "summarize the repository",
    title: "Summary",
    run_in_background: true,
  };

  it("refuses to spawn from a turn whose context carries excluded project skill content", async () => {
    // The child's request is outside this turn's consent gate; a live read
    // (PTC programs included) followed by a spawn would hand the withheld
    // content to another model.
    using tempDir = new TestTempDir("test-task-tool-project-content-refusal");
    const create = mock(() =>
      Ok({ taskId: "child", kind: "agent" as const, status: "running" as const })
    );
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create } as unknown as TaskService,
      excludeProjectSkillContent: true,
      projectSkillContentInContext: () => true,
    });
    await Promise.resolve(
      expect(Promise.resolve(tool.execute!(spawnArgs, mockToolCallOptions))).rejects.toThrow(
        TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR
      )
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("reads trust once before a grouped launch, then starts every member stamped", async () => {
    // Every member's create starts in one synchronous pass, so the gate is read right before
    // that pass: no member can start ahead of the check, and none waits on another.
    using tempDir = new TestTempDir("test-task-tool-group-trust");
    const order: string[] = [];
    let launched = 0;
    const create = mock((_args: { carriesProjectSkillContent?: boolean }) => {
      order.push("create");
      launched += 1;
      return Ok({
        taskId: `child-${launched}`,
        kind: "agent" as const,
        status: "running" as const,
      });
    });
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create } as unknown as TaskService,
      projectSkillContentInContext: () => true,
      projectSkillContentStillReadable: () => {
        order.push("trust");
        return Promise.resolve(true);
      },
    });
    await tool.execute!({ ...spawnArgs, n: 3 }, mockToolCallOptions);
    expect(create).toHaveBeenCalledTimes(3);
    expect(order.lastIndexOf("trust")).toBeLessThan(order.indexOf("create"));
    for (const call of create.mock.calls) {
      expect(call[0]).toMatchObject({ carriesProjectSkillContent: true });
    }
  });

  it("refuses the whole group when trust is gone at launch", async () => {
    using tempDir = new TestTempDir("test-task-tool-group-revoked");
    let trusted = true;
    const create = mock(() =>
      Ok({ taskId: "child", kind: "agent" as const, status: "running" as const })
    );
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create } as unknown as TaskService,
      projectSkillContentInContext: () => true,
      // Trusted at the call's first read, revoked by the launch check.
      projectSkillContentStillReadable: () => {
        const answer = trusted;
        trusted = false;
        return Promise.resolve(answer);
      },
    });
    let error: unknown;
    try {
      await tool.execute!({ ...spawnArgs, n: 3 }, mockToolCallOptions);
    } catch (caught) {
      error = caught;
    }
    expect(create).not.toHaveBeenCalled();
    expect(String(error)).toContain(TASK_PROJECT_SKILL_CONTENT_WITHHELD_ERROR);
  });

  it("stamps the spawn with the context's project skill provenance under trust", async () => {
    using tempDir = new TestTempDir("test-task-tool-project-content-stamp");
    const create = mock((_args: { carriesProjectSkillContent?: boolean }) =>
      Ok({ taskId: "child", kind: "agent" as const, status: "running" as const })
    );
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create } as unknown as TaskService,
      projectSkillContentInContext: () => true,
      projectSkillContentStillReadable: () => Promise.resolve(true),
    });
    await tool.execute!(spawnArgs, mockToolCallOptions);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ carriesProjectSkillContent: true });

    const clean = mock((_args: { carriesProjectSkillContent?: boolean }) =>
      Ok({ taskId: "child2", kind: "agent" as const, status: "running" as const })
    );
    const cleanTool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: { create: clean } as unknown as TaskService,
    });
    await cleanTool.execute!(spawnArgs, mockToolCallOptions);
    expect(clean.mock.calls[0]?.[0]).not.toHaveProperty("carriesProjectSkillContent");
  });
});

describe("task tool report provenance", () => {
  const spawnArgs = {
    agentId: "explore",
    prompt: "summarize the repository",
    title: "Summary",
    run_in_background: false,
  };
  const taskServiceWithReport = (carriesProjectSkillContent: boolean | undefined) =>
    ({
      create: mock(() =>
        Ok({ taskId: "child", kind: "agent" as const, status: "running" as const })
      ),
      waitForAgentReport: () =>
        Promise.resolve({
          reportMarkdown: "The project skill says X",
          title: "Findings",
          structuredOutput: { x: 1 },
          carriesProjectSkillContent,
        }),
    }) as unknown as TaskService;

  it("withholds a report distilled from project skill content when the turn excludes it", async () => {
    using tempDir = new TestTempDir("test-task-tool-report-withheld");
    const tool = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: taskServiceWithReport(true),
      excludeProjectSkillContent: true,
    });
    const result = (await tool.execute!(spawnArgs, mockToolCallOptions)) as Record<string, unknown>;
    expect(result.status).toBe("completed");
    expect(result.reportMarkdown).toBe(TASK_REPORT_WITHHELD_MESSAGE);
    expect(result.title).toBeUndefined();
    expect(result.structuredOutput).toBeUndefined();
    expect(result.carriesProjectSkillContent).toBeUndefined();
  });

  it("stamps a carrying report under trust and leaves a clean one unstamped", async () => {
    using tempDir = new TestTempDir("test-task-tool-report-stamped");
    for (const provenance of [true]) {
      const tool = createTaskTool({
        ...createTestToolConfig(tempDir.path),
        taskService: taskServiceWithReport(provenance),
      });
      const result = (await tool.execute!(spawnArgs, mockToolCallOptions)) as Record<
        string,
        unknown
      >;
      expect(result.reportMarkdown).toBe("The project skill says X");
      expect(result.carriesProjectSkillContent).toBe(true);
    }
    const clean = createTaskTool({
      ...createTestToolConfig(tempDir.path),
      taskService: taskServiceWithReport(false),
    });
    const result = (await clean.execute!(spawnArgs, mockToolCallOptions)) as Record<
      string,
      unknown
    >;
    expect(result.carriesProjectSkillContent).toBeUndefined();
  });
});
