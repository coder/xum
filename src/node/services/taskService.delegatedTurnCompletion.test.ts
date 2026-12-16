import * as path from "path";
import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import assert from "node:assert";
import type { Config } from "@/node/config";
import { Ok, type Result } from "@/common/types/result";
import type { StreamEndEvent } from "@/common/types/stream";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import type { TaskService } from "@/node/services/taskService";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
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
  workspaceTurnSnapshot,
} from "@/node/services/taskService.testHarness";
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
  taskService: TaskService;
  /** The workspace the delegated work runs in. */
  workspaceId: string;
  /** Metadata a stream of this work carries (a turn's correlation, the agent it runs). */
  streamMetadata: Partial<StreamEndEvent["metadata"]>;
  /** The host's sendMessage: every prompt Xum sends to a workspace. */
  sendMessage: ReturnType<typeof mock>;
  /** The status of the work's handle: the sub-agent's task status, or the turn handle's. */
  readStatus: () => Promise<string | undefined>;
  /** The status the handle has while the work is still asked to finish. */
  openStatus: string;
}

function isRecoveryPromptTo(workspaceId: string, call: unknown[]): boolean {
  return (
    call[0] === workspaceId &&
    typeof call[1] === "string" &&
    call[1].includes(RECOVERY_PROMPT_MARKER)
  );
}

describe("delegated turn completion parity", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await createTaskServiceTestRoot();
  });
  afterEach(async () => {
    await removeTaskServiceTestRoot(rootDir);
  });

  /** A running explore sub-agent of a root workspace. */
  async function startSubAgent(): Promise<DelegatedWork> {
    const config = await createTestConfig(rootDir);
    const projectPath = path.join(rootDir, "repo");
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
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    return {
      taskService,
      workspaceId: childId,
      streamMetadata: { agentId: "explore" },
      sendMessage,
      readStatus: () => Promise.resolve(findWorkspaceInConfig(config, childId)?.taskStatus),
      openStatus: "awaiting_report",
    };
  }

  /** A running exec turn in a new workspace of a root workspace. */
  async function startTurn(): Promise<DelegatedWork> {
    const { parentId, taskService, workspaceMocks, created } =
      await startWorkspaceTurnForTest(rootDir);
    // Only the turn's own prompt so far; what follows is the stream end's doing.
    workspaceMocks.sendMessage.mockClear();
    return {
      taskService,
      workspaceId: created.workspaceId,
      streamMetadata: {
        agentId: "exec",
        muxMetadata: workspaceTurnMuxMetadata(parentId, created.taskId),
      },
      sendMessage: workspaceMocks.sendMessage,
      readStatus: async () =>
        (await workspaceTurnSnapshot(taskService, parentId, created.taskId))?.status,
      openStatus: "running",
    };
  }

  const startDelegatedWork: Record<DelegationPath, () => Promise<DelegatedWork>> = {
    "sub-agent": startSubAgent,
    "workspace turn": startTurn,
  };

  // Endings that are not a final response: the model stopped early, said nothing, or the provider
  // did not say how the stream ended (a missing finish reason is no proof of a clean stop).
  const UNFINISHED_ENDINGS: ReadonlyArray<{
    ending: string;
    finishReason: StreamEndEvent["metadata"]["finishReason"];
    parts: StreamEndEvent["parts"];
  }> = [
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

    await streamEnd(work.taskService, {
      type: "stream-end",
      workspaceId: work.workspaceId,
      messageId: "msg-unfinished",
      metadata: {
        model: "openai:gpt-5.5-pro",
        ...work.streamMetadata,
        ...(row.finishReason != null ? { finishReason: row.finishReason } : {}),
      },
      parts: row.parts,
    });
    await flushTerminalAttentionDrains(work.taskService);

    expect({
      askedToFinish: work.sendMessage.mock.calls.some((call) =>
        isRecoveryPromptTo(work.workspaceId, call)
      ),
      status: await work.readStatus(),
    }).toEqual({ askedToFinish: true, status: work.openStatus });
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

  /** The creator's view of a handle: one non-blocking task_await, as the creator's tool runs it. */
  async function creatorAwait(
    config: Config,
    taskService: TaskService,
    creatorWorkspaceId: string,
    taskId: string
  ): Promise<Record<string, unknown> | undefined> {
    const awaitTool = createTaskAwaitTool({
      ...createTestToolConfig(rootDir, {
        workspaceId: creatorWorkspaceId,
        sessionsDir: path.join(config.sessionsDir, creatorWorkspaceId),
      }),
      taskService,
      workspaceTurnManager: workspaceTurnManagerFor(taskService),
    });
    const awaited = (await awaitTool.execute!(
      { task_ids: [taskId], timeout_secs: 0 },
      mockToolCallOptions
    )) as { results: Array<Record<string, unknown>> };
    return awaited.results[0];
  }

  /**
   * A stream end in which the agent's propose_plan succeeded. A plan agent requires propose_plan,
   * so its stream stops at the tool's result (a required-tool stop) with no text after it.
   */
  function proposePlanStreamEnd(
    workspaceId: string,
    metadata: Partial<StreamEndEvent["metadata"]>
  ): StreamEndEvent {
    return {
      type: "stream-end",
      workspaceId,
      messageId: "assistant-plan-output",
      metadata: {
        model: "openai:gpt-4o-mini",
        finishReason: "tool-calls",
        stopCause: { kind: "required-tool" },
        ...metadata,
      },
      parts: [
        {
          type: "dynamic-tool",
          toolCallId: "propose-plan-call-1",
          toolName: "propose_plan",
          state: "output-available",
          output: { success: true, planPath: "/tmp/test-plan.md" },
          input: { plan: "test plan" },
        },
      ],
    };
  }

  /** A plan run whose propose_plan stream end a test delivers. */
  interface PlanRun {
    config: Config;
    taskService: TaskService;
    creatorWorkspaceId: string;
    /** The ID the creator awaits: the sub-agent's workspace ID, or the turn's wst_ handle. */
    taskId: string;
    /** The workspace the plan agent runs in. */
    workspaceId: string;
    streamMetadata: Partial<StreamEndEvent["metadata"]>;
    /** Where the plan agent's plan file lives (its workspace's canonical plan path). */
    planPath: string;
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
    const { workspaceService } = createWorkspaceServiceMocks({ getInfo });
    const { aiService } = createAIServiceMocks(config);
    const { taskService } = createTaskServiceHarness(config, { workspaceService, aiService });
    return {
      config,
      taskService,
      creatorWorkspaceId: parentId,
      taskId: childId,
      workspaceId: childId,
      streamMetadata: { agentId },
      planPath: path.join(os.homedir(), ".xum", "plans", projectName, `${childName}.md`),
    };
  }

  /** A running plan-like turn in a new workspace of a root workspace. */
  async function startPlanTurn(agentId: string): Promise<PlanRun> {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn"]);
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    // The target is a project-directory local workspace: its checkout is the project root, where
    // the custom agent's definition lives.
    if (agentId === CUSTOM_PLAN_AGENT_ID) await writeCustomPlanAgent(projectPath);
    const target = createWorkspaceTurnMetadata(projectPath);
    const create = mock(async (): Promise<Result<{ metadata: WorkspaceMetadata }>> => {
      await config.editConfig((cfg) => {
        const project = cfg.projects.get(projectPath);
        assert(project, "test project must exist");
        project.workspaces.push({
          path: projectPath,
          id: target.id,
          name: target.name,
          title: target.title,
          createdAt: target.createdAt,
          runtimeConfig: target.runtimeConfig,
        });
        return cfg;
      });
      return Ok({ metadata: target });
    });
    const getInfo = mock((workspaceId: string) =>
      Promise.resolve(
        workspaceId === target.id ? { ...target, namedWorkspacePath: projectPath } : null
      )
    );
    const sendMessage = mock(async (...args: unknown[]): Promise<Result<void>> => {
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
    const { workspaceService } = createWorkspaceServiceMocks({ create, getInfo, sendMessage });
    const { taskService } = createTaskServiceHarness(config, { workspaceService });
    const created = await workspaceTurnManagerFor(taskService).createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      agentId,
      prompt: "Plan a small change",
      title: "Plan turn",
      workspace: { mode: "new" },
    });
    assert(created.success, `createWorkspaceTurn failed: ${JSON.stringify(created)}`);
    const record = await new TaskHandleStore(config).getWorkspaceTurn(
      parentId,
      created.data.taskId
    );
    assert(record, "the turn's handle record must exist");
    return {
      config,
      taskService,
      creatorWorkspaceId: parentId,
      taskId: created.data.taskId,
      workspaceId: created.data.workspaceId,
      streamMetadata: {
        agentId,
        muxMetadata: workspaceTurnMuxMetadata(parentId, created.data.taskId, record.turnId),
      },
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

    await streamEnd(run.taskService, proposePlanStreamEnd(run.workspaceId, run.streamMetadata));
    await flushTerminalAttentionDrains(run.taskService);

    const result = await creatorAwait(
      run.config,
      run.taskService,
      run.creatorWorkspaceId,
      run.taskId
    );
    expect({
      status: result?.status,
      reportMarkdown: result?.reportMarkdown,
      title: result?.title,
    }).toEqual({ status: "completed", reportMarkdown: PLAN_TEXT, title: "Proposed plan" });
  });
});
