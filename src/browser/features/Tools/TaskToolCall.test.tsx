import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { GlobalWindow } from "happy-dom";

import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";

import { createMuxMessage, type DisplayedMessage } from "@/common/types/message";
import { buildDisplayedMessagesForMessage } from "@/browser/utils/messages/displayedMessageBuilder";
import { NestedToolsContainer } from "./Shared/NestedToolsContainer";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { computeTaskReportLinking } from "@/browser/utils/messages/taskReportLinking";
import { pageToolText, type ToolTextPage } from "@/common/utils/tools/pageToolText";
import * as RealWorkspaceContextModule from "@/browser/contexts/WorkspaceContext";
import * as RealSubagentTranscriptDialogModule from "@/browser/features/Tools/SubagentTranscriptDialog";
import * as RealElapsedTimeDisplayModule from "@/browser/features/Tools/Shared/ElapsedTimeDisplay";
import * as RealProvidersConfigModule from "@/browser/hooks/useProvidersConfig";
import { createMappedAliasProvidersConfig, MAPPED_ALIAS_MODEL } from "@/browser/testUtils";
import type { ProvidersConfigMap } from "@/common/orpc/types";
import { restoreModulesAfterSuite } from "../../../../tests/ui/moduleMocks";

let workspaceContextMock: {
  workspaceMetadata: Map<string, FrontendWorkspaceMetadata>;
  setSelectedWorkspace?: (selection: unknown) => void;
} | null = null;
let providersConfigMock: ProvidersConfigMap | null = null;
const realProvidersConfigModule = { ...RealProvidersConfigModule };

// Restore the real modules after this suite so the partial stubs cannot leak into later
// suites that render the real components (e.g. AgentContext.test uses the real provider).
restoreModulesAfterSuite([
  ["@/browser/contexts/WorkspaceContext", { ...RealWorkspaceContextModule }],
  ["@/browser/features/Tools/SubagentTranscriptDialog", { ...RealSubagentTranscriptDialogModule }],
  ["@/browser/features/Tools/Shared/ElapsedTimeDisplay", { ...RealElapsedTimeDisplayModule }],
  ["@/browser/hooks/useProvidersConfig", realProvidersConfigModule],
]);
void mock.module("@/browser/contexts/WorkspaceContext", () => ({
  useOptionalWorkspaceContext: () => workspaceContextMock,
  toWorkspaceSelection: (workspace: FrontendWorkspaceMetadata) => workspace,
}));

void mock.module("@/browser/features/Tools/SubagentTranscriptDialog", () => ({
  SubagentTranscriptDialog: () => null,
}));

void mock.module("@/browser/hooks/useProvidersConfig", () => ({
  ...realProvidersConfigModule,
  useProvidersConfig: () => ({
    ...realProvidersConfigModule.useProvidersConfig(),
    config: providersConfigMock,
  }),
}));

void mock.module("@/browser/features/Tools/Shared/ElapsedTimeDisplay", () => ({
  ElapsedTimeDisplay: ({
    startedAt,
    isActive,
    prefix,
    separator,
  }: {
    startedAt: number | undefined;
    isActive: boolean;
    prefix?: string;
    separator?: string;
  }) => (
    <span
      data-testid="elapsed-time"
      data-active={String(isActive)}
      data-prefix={prefix ?? ""}
      data-separator={separator ?? " • "}
      data-started-at={startedAt == null ? "missing" : String(startedAt)}
    />
  ),
}));

import { GenericToolCall } from "./GenericToolCall";
import { getToolComponent } from "./Shared/getToolComponent";

const workspaceTaskArgs = {
  kind: "workspace" as const,
  prompt: "Investigate this issue in a separate workspace.",
  title: "Workspace investigation",
  run_in_background: true,
};
const TaskToolCall = getToolComponent("task", workspaceTaskArgs, undefined);

function createWorkspaceMetadata(
  overrides: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return {
    id: "workspace-1",
    name: "workspace-task",
    projectName: "project",
    projectPath: "/project",
    runtimeConfig: { type: "local" },
    namedWorkspacePath: "/project/workspace-task",
    ...overrides,
  };
}

const taskAwaitArgs = { task_ids: ["task-1"], timeout_secs: 70 };
const TaskAwaitToolCall = getToolComponent("task_await", taskAwaitArgs, undefined);

function createToolMessage(overrides: {
  toolName: string;
  args: unknown;
  result?: unknown;
}): DisplayedMessage {
  return {
    type: "tool",
    id: "tool-msg-1",
    historyId: "hist-1",
    toolCallId: "call-1",
    status: "completed",
    isPartial: false,
    historySequence: 1,
    ...overrides,
  };
}

function renderTaskAwaitToolCall(props: Record<string, unknown> = {}) {
  return render(
    <TooltipProvider>
      <TaskAwaitToolCall
        args={taskAwaitArgs}
        status="executing"
        startedAt={1_700_000_000_000}
        {...props}
      />
    </TooltipProvider>
  );
}

describe("TaskToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;

    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    workspaceContextMock = null;
    providersConfigMock = null;
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("renders legacy variants task calls generically", () => {
    expect(
      getToolComponent(
        "task",
        {
          subagent_type: "explore",
          prompt: "Review ${variant}",
          title: "Split review",
          variants: ["frontend", "backend"],
        },
        undefined
      )
    ).toBe(GenericToolCall);
  });

  test("labels workspace tasks and opens their created workspace", () => {
    const workspace = createWorkspaceMetadata({
      id: "created-workspace-1",
      title: "Created workspace",
    });
    const setSelectedWorkspace = mock((selection: unknown) => {
      void selection;
    });
    workspaceContextMock = {
      workspaceMetadata: new Map([[workspace.id, workspace]]),
      setSelectedWorkspace,
    };

    const view = render(
      <TooltipProvider>
        <TaskToolCall
          args={workspaceTaskArgs}
          result={{
            status: "running",
            taskId: "wst_workspace_turn",
            workspaceId: workspace.id,
            handleKind: "workspace_turn",
            note: "Task started in background.",
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    expect(view.queryByText("unknown")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Open workspace" }));

    expect(setSelectedWorkspace).toHaveBeenCalledTimes(1);
    expect(setSelectedWorkspace.mock.calls[0][0]).toEqual(workspace);
  });

  test("prefers live workspace settings over the result snapshot", () => {
    // A plan child's auto-handoff to exec rewrites live metadata after launch; the
    // result snapshot keeps the stale plan-phase settings.
    const workspace = createWorkspaceMetadata({
      id: "task-child-1",
      taskModelString: "anthropic:claude-opus-5",
      taskThinkingLevel: "high",
    });
    workspaceContextMock = {
      workspaceMetadata: new Map([[workspace.id, workspace]]),
    };

    const agentTaskArgs = {
      subagent_type: "plan",
      prompt: "Plan then implement.",
      title: "Plan task",
      run_in_background: true,
    };
    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={{
            status: "running",
            taskId: "task-child-1",
            modelString: "openai:gpt-5.2",
            thinkingLevel: "low",
            note: "Task started in background.",
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task"));

    const settings = view.container.querySelector("[data-task-ai-settings]");
    expect(settings?.textContent).toContain("Opus 5");
    expect(settings?.textContent).toContain("thinking: high");
    expect(settings?.textContent).not.toContain("thinking: low");
  });

  test("labels best-of candidates by their group index when a middle candidate failed to spawn", () => {
    // The partial result lists only the spawned candidates, so candidate 2's slot is missing.
    const groupId = "task-group:parent:call-1";
    const spawned = [0, 2].map((index) =>
      createWorkspaceMetadata({
        id: `task-child-${index + 1}`,
        bestOf: { groupId, index, total: 3 },
      })
    );
    workspaceContextMock = {
      workspaceMetadata: new Map(spawned.map((workspace) => [workspace.id, workspace])),
    };

    const bestOfArgs = {
      subagent_type: "explore",
      prompt: "Compare three approaches.",
      title: "Best of 3",
      run_in_background: true,
      n: 3,
    };
    const AgentTaskToolCall = getToolComponent("task", bestOfArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={bestOfArgs}
          result={{
            status: "running",
            taskIds: ["task-child-1", "task-child-3"],
            tasks: [
              { taskId: "task-child-1", status: "running" },
              { taskId: "task-child-3", status: "running" },
            ],
            note: "Grouped task creation spawned 2 of 3 task(s); 1 failed: workspace creation failed.",
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task"));

    const text = view.container.textContent ?? "";
    expect(text).toContain("candidate 1");
    expect(text).toContain("candidate 3");
    expect(text).not.toContain("candidate 2");
  });

  test("prefers linked report settings over the spawn snapshot after cleanup", () => {
    // Workspace already cleaned up; the task_await-linked report carries the exec
    // settings while the spawn result kept the stale plan-phase ones.
    workspaceContextMock = { workspaceMetadata: new Map() };

    const agentTaskArgs = {
      subagent_type: "plan",
      prompt: "Plan then implement.",
      title: "Plan task",
      run_in_background: true,
    };
    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={{
            status: "running",
            taskId: "task-child-3",
            modelString: "openai:gpt-5.2",
            thinkingLevel: "low",
            note: "Task started in background.",
          }}
          taskReportLinking={{
            reportByTaskId: new Map([
              [
                "task-child-3",
                {
                  taskId: "task-child-3",
                  reportMarkdown: "done",
                  modelString: "anthropic:claude-opus-5",
                  thinkingLevel: "high",
                },
              ],
            ]),
            suppressReportInAwaitTaskIds: new Set(["task-child-3"]),
            spawnTitleByTaskId: new Map(),
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task"));

    const settings = view.container.querySelector("[data-task-ai-settings]");
    expect(settings?.textContent).toContain("Opus 5");
    expect(settings?.textContent).toContain("thinking: high");
    expect(settings?.textContent).not.toContain("thinking: low");
  });

  test("shows every page of a paged report on the spawn card", () => {
    workspaceContextMock = { workspaceMetadata: new Map() };
    const agentTaskArgs = {
      subagent_type: "explore",
      prompt: "Look around.",
      title: "Explore task",
      run_in_background: true,
    };
    const spawnResult = { status: "running", taskId: "task-paged", note: "Started." };
    const awaitPage = (offset: number | undefined, reportMarkdown: string, next?: number) =>
      createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["task-paged"], ...(offset != null ? { offset_chars: offset } : {}) },
        result: {
          results: [
            {
              status: "completed",
              taskId: "task-paged",
              reportMarkdown,
              ...(next != null ? { nextCharOffset: next } : {}),
            },
          ],
        },
      });
    const firstPage = "First page of the report. ";
    const linking = computeTaskReportLinking([
      createToolMessage({ toolName: "task", args: agentTaskArgs, result: spawnResult }),
      awaitPage(undefined, firstPage, firstPage.length),
      awaitPage(firstPage.length, "Second page of the report."),
    ]);
    expect(linking.suppressReportInAwaitTaskIds.has("task-paged")).toBe(true);

    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={spawnResult}
          taskReportLinking={linking}
          status="completed"
        />
      </TooltipProvider>
    );
    fireEvent.click(view.getByText("task"));

    expect(view.container.textContent).toContain(
      "First page of the report. Second page of the report."
    );
  });

  test("keeps the later pages when the agent rereads an earlier page", () => {
    workspaceContextMock = { workspaceMetadata: new Map() };
    const agentTaskArgs = {
      subagent_type: "explore",
      prompt: "Look around.",
      title: "Explore task",
      run_in_background: true,
    };
    const spawnResult = { status: "running", taskId: "task-reread", note: "Started." };
    const report = "Page zero. Page one. Page two.";
    const awaitPage = (offset: number) => {
      const page = pageToolText(report, offset, 10);
      return createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["task-reread"], ...(offset > 0 ? { offset_chars: offset } : {}) },
        result: {
          results: [
            {
              status: "completed",
              taskId: "task-reread",
              reportMarkdown: page.text,
              ...(page.startCharOffset != null ? { startCharOffset: page.startCharOffset } : {}),
              ...(page.nextCharOffset != null ? { nextCharOffset: page.nextCharOffset } : {}),
            },
          ],
        },
      });
    };
    const linking = computeTaskReportLinking([
      createToolMessage({ toolName: "task", args: agentTaskArgs, result: spawnResult }),
      awaitPage(0),
      awaitPage(10),
      awaitPage(20),
      // The agent reads the first page again after the last one.
      awaitPage(0),
    ]);
    expect(linking.reportByTaskId.get("task-reread")?.reportMarkdown).toBe(report);
    expect(linking.suppressReportInAwaitTaskIds.has("task-reread")).toBe(true);

    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={spawnResult}
          taskReportLinking={linking}
          status="completed"
        />
      </TooltipProvider>
    );
    fireEvent.click(view.getByText("task"));
    expect(view.container.textContent).toContain(report);
  });

  describe("paged foreground reports", () => {
    const report = "Page zero. Page one. Page two.";
    const foregroundArgs = {
      subagent_type: "explore",
      prompt: "Look around.",
      title: "Explore task",
      run_in_background: false,
    };
    const firstPage = pageToolText(report, 0, 10);
    const awaitPage = (taskId: string, offset: number, text = report) => {
      const page = pageToolText(text, offset, 10);
      return createToolMessage({
        toolName: "task_await",
        args: { task_ids: [taskId], ...(offset > 0 ? { offset_chars: offset } : {}) },
        result: {
          results: [
            {
              status: "completed",
              taskId,
              reportMarkdown: page.text,
              ...(page.startCharOffset != null ? { startCharOffset: page.startCharOffset } : {}),
              ...(page.nextCharOffset != null ? { nextCharOffset: page.nextCharOffset } : {}),
            },
          ],
        },
      });
    };
    const renderCard = (result: unknown, laterMessages: DisplayedMessage[]) => {
      workspaceContextMock = { workspaceMetadata: new Map() };
      const linking = computeTaskReportLinking([
        createToolMessage({ toolName: "task", args: foregroundArgs, result }),
        ...laterMessages,
      ]);
      const AgentTaskToolCall = getToolComponent("task", foregroundArgs, undefined);
      const view = render(
        <TooltipProvider>
          <AgentTaskToolCall
            args={foregroundArgs}
            result={result}
            taskReportLinking={linking}
            status="completed"
          />
        </TooltipProvider>
      );
      fireEvent.click(view.getByText("task"));
      return { linking, text: view.container.textContent ?? "" };
    };
    const singleResult = (taskId: string) => ({
      status: "completed",
      taskId,
      reportMarkdown: firstPage.text,
      nextCharOffset: firstPage.nextCharOffset,
    });

    test("shows the whole report after the agent rereads every page from 0", () => {
      const card = renderCard(singleResult("fg-reread"), [
        awaitPage("fg-reread", 0),
        awaitPage("fg-reread", 10),
        awaitPage("fg-reread", 20),
      ]);
      expect(card.linking.suppressReportInAwaitTaskIds.has("fg-reread")).toBe(true);
      expect(card.text).toContain(report);
    });

    test("joins continuation pages onto a best-of candidate's first page", () => {
      const card = renderCard(
        {
          status: "completed",
          taskIds: ["fg-a", "fg-b"],
          reports: [
            {
              taskId: "fg-a",
              reportMarkdown: firstPage.text,
              nextCharOffset: firstPage.nextCharOffset,
            },
            { taskId: "fg-b", reportMarkdown: "Short report." },
          ],
        },
        [awaitPage("fg-a", 10), awaitPage("fg-a", 20)]
      );
      expect(card.linking.suppressReportInAwaitTaskIds.has("fg-a")).toBe(true);
      expect(card.text).toContain(report);
      expect(card.text).toContain("Short report.");
    });

    test("joins continuation pages onto a completed candidate of a pending best-of group", () => {
      // One candidate finished with a report longer than one page; the other was backgrounded,
      // so the foreground result has a pending status (buildPendingTaskResult).
      const continuation = pageToolText(report, 10, 100);
      const pendingResult = {
        status: "running",
        taskIds: ["fg-done", "fg-bg"],
        tasks: [
          { taskId: "fg-done", status: "completed" },
          { taskId: "fg-bg", status: "interrupted" },
        ],
        note: "Tasks were sent to background because a new message was queued.",
        reports: [
          {
            taskId: "fg-done",
            reportMarkdown: firstPage.text,
            nextCharOffset: firstPage.nextCharOffset,
          },
        ],
      };
      const continuationRead = createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["fg-done"], offset_chars: firstPage.nextCharOffset },
        result: {
          results: [
            {
              status: "completed",
              taskId: "fg-done",
              reportMarkdown: continuation.text,
              startCharOffset: continuation.startCharOffset,
            },
          ],
        },
      });
      const linking = computeTaskReportLinking([
        createToolMessage({ toolName: "task", args: foregroundArgs, result: pendingResult }),
        continuationRead,
      ]);
      expect(linking.reportByTaskId.get("fg-done")?.reportMarkdown).toBe(report);
      expect(linking.suppressReportInAwaitTaskIds.has("fg-done")).toBe(true);
      expect(renderCard(pendingResult, [continuationRead]).text).toContain(report);
    });

    test("skips malformed foreground report entries instead of throwing", () => {
      // A partly corrupted chat.jsonl can hold null or non-object `reports` entries; the
      // transcript must still render (self-healing), and the valid entry still joins.
      const corruptResult = {
        status: "completed",
        taskIds: ["fg-ok"],
        reports: [
          null,
          "not a report",
          7,
          {
            taskId: "fg-ok",
            reportMarkdown: firstPage.text,
            nextCharOffset: firstPage.nextCharOffset,
          },
        ],
      };
      const linking = computeTaskReportLinking([
        createToolMessage({ toolName: "task", args: foregroundArgs, result: corruptResult }),
      ]);
      expect(linking.reportByTaskId.get("fg-ok")?.reportMarkdown).toBe(firstPage.text);
      expect(renderCard(corruptResult, []).text).toContain(firstPage.text);
    });

    test("ignores tool rows named after Object.prototype members", () => {
      // A persisted toolName is untrusted: "__proto__" or "constructor" must not resolve to a
      // prototype member and throw while the transcript renders.
      const linking = computeTaskReportLinking([
        createToolMessage({ toolName: "__proto__", args: {}, result: {} }),
        createToolMessage({ toolName: "constructor", args: {}, result: {} }),
        createToolMessage({
          toolName: "task",
          args: foregroundArgs,
          result: singleResult("fg-ok"),
        }),
        awaitPage("fg-ok", 10),
        awaitPage("fg-ok", 20),
      ]);
      expect(linking.reportByTaskId.get("fg-ok")?.reportMarkdown).toBe(report);
    });

    test("starts a new join when a woken task reports again", () => {
      // The second attempt's first page matches the first attempt's text.
      const secondReport = "Page zero. Fresh end.";
      const card = renderCard(singleResult("fg-again"), [
        awaitPage("fg-again", 10),
        awaitPage("fg-again", 20),
        createToolMessage({
          toolName: "task_send_message",
          args: { task_id: "fg-again", message: "Once more." },
          result: { status: "reactivated", taskId: "fg-again" },
        }),
        awaitPage("fg-again", 0, secondReport),
      ]);
      expect(card.linking.reportByTaskId.get("fg-again")?.reportMarkdown).toBe("Page zero.");
      expect(card.text).not.toContain("Page one.");
    });
  });

  test("joins a report page at the start the pager rounded to", () => {
    // offset_chars 10 points inside the emoji's surrogate pair: the pager starts at 9.
    const report = `${"a".repeat(9)}😀tail`;
    const first = pageToolText(report, 0, 9);
    const second = pageToolText(report, 10);
    expect(second.startCharOffset).toBe(9);
    const awaitPage = (args: Record<string, unknown>, page: ToolTextPage) =>
      createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["task-pair"], ...args },
        result: {
          results: [
            {
              status: "completed",
              taskId: "task-pair",
              reportMarkdown: page.text,
              ...(page.startCharOffset != null ? { startCharOffset: page.startCharOffset } : {}),
            },
          ],
        },
      });
    const linking = computeTaskReportLinking([
      createToolMessage({
        toolName: "task",
        args: { subagent_type: "explore", prompt: "p", title: "t", run_in_background: true },
        result: { status: "running", taskId: "task-pair" },
      }),
      awaitPage({}, first),
      awaitPage({ offset_chars: 10 }, second),
    ]);
    expect(linking.reportByTaskId.get("task-pair")?.reportMarkdown).toBe(report);
  });

  test("keeps await rows visible when report pages leave a gap", () => {
    const linking = computeTaskReportLinking([
      createToolMessage({
        toolName: "task",
        args: { subagent_type: "explore", prompt: "p", title: "t", run_in_background: true },
        result: { status: "running", taskId: "task-gap" },
      }),
      // Only a later page is in the transcript (the first was read in an earlier context).
      createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["task-gap"], offset_chars: 50_000 },
        result: {
          results: [{ status: "completed", taskId: "task-gap", reportMarkdown: "Late page." }],
        },
      }),
    ]);
    expect(linking.suppressReportInAwaitTaskIds.has("task-gap")).toBe(false);
  });

  test("keeps a later page's await row visible when the first page is read after it", () => {
    const report = "Page zero. Page one.";
    const awaitPage = (offset: number) => {
      const page = pageToolText(report, offset, 10);
      return createToolMessage({
        toolName: "task_await",
        args: { task_ids: ["task-late-first"], offset_chars: offset },
        result: {
          results: [
            {
              status: "completed",
              taskId: "task-late-first",
              reportMarkdown: page.text,
              ...(page.nextCharOffset != null ? { nextCharOffset: page.nextCharOffset } : {}),
            },
          ],
        },
      });
    };
    const linking = computeTaskReportLinking([
      createToolMessage({
        toolName: "task",
        args: { subagent_type: "explore", prompt: "p", title: "t", run_in_background: true },
        result: { status: "running", taskId: "task-late-first" },
      }),
      awaitPage(10),
      awaitPage(0),
    ]);
    expect(linking.reportByTaskId.get("task-late-first")?.reportMarkdown).toBe("Page zero.");
    expect(linking.suppressReportInAwaitTaskIds.has("task-late-first")).toBe(false);
  });

  test("falls back to result-carried settings after workspace cleanup", () => {
    workspaceContextMock = { workspaceMetadata: new Map() };

    const agentTaskArgs = {
      subagent_type: "explore",
      prompt: "Look around.",
      title: "Explore task",
      run_in_background: true,
    };
    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={{
            status: "running",
            taskId: "task-child-2",
            modelString: "openai:gpt-5.2",
            thinkingLevel: "low",
            note: "Task started in background.",
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task"));

    const settings = view.container.querySelector("[data-task-ai-settings]");
    expect(settings?.textContent).toContain("thinking: low");
  });

  test("labels a mapped alias's thinking from its target model", () => {
    workspaceContextMock = { workspaceMetadata: new Map() };
    providersConfigMock = createMappedAliasProvidersConfig();

    const agentTaskArgs = {
      subagent_type: "explore",
      prompt: "Look around.",
      title: "Explore task",
      run_in_background: true,
    };
    const AgentTaskToolCall = getToolComponent("task", agentTaskArgs, undefined);
    const view = render(
      <TooltipProvider>
        <AgentTaskToolCall
          args={agentTaskArgs}
          result={{
            status: "running",
            taskId: "task-child-3",
            modelString: MAPPED_ALIAS_MODEL,
            thinkingLevel: "max",
            note: "Task started in background.",
          }}
          status="completed"
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task"));

    const settings = view.container.querySelector("[data-task-ai-settings]");
    expect(settings?.textContent).toContain("thinking: max");
  });
});

describe("TaskAwaitToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;

    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    workspaceContextMock = null;
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("shows elapsed time while task_await is executing", () => {
    const startedAt = 1_700_000_000_123;

    const view = renderTaskAwaitToolCall({ startedAt });

    const timer = view.getByTestId("elapsed-time");
    expect(timer.dataset.active).toBe("true");
    expect(timer.dataset.startedAt).toBe(String(startedAt));
    expect(timer.dataset.prefix).toBe("");
    expect(view.getByText("Waiting for 1 task")).toBeDefined();
    expect(timer.dataset.separator).toBe("");
  });

  test("summarizes completed polls without generic tool chrome", () => {
    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: { results: [{ status: "running", taskId: "task-1" }] },
    });

    expect(view.getByText("Still waiting for 1 task")).toBeDefined();
    expect(view.queryByText("task_await")).toBeNull();
  });

  test("renders interrupted waits as terminal instead of still waiting", () => {
    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: { results: [{ status: "interrupted", taskId: "task-1" }] },
    });

    expect(view.getByText("1 task interrupted")).toBeDefined();
    expect(view.queryByText(/still waiting/i)).toBeNull();
  });

  test("treats interrupted error rows as cancelled waits, not failed tasks", () => {
    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: {
        results: [{ status: "error", taskId: "task-1", error: "Interrupted" }],
      },
    });

    expect(view.getByText("1 task interrupted")).toBeDefined();
    expect(view.queryByText("1 task failed")).toBeNull();
  });

  test("renders call-level interruption as terminal", () => {
    const view = renderTaskAwaitToolCall({ status: "interrupted", result: undefined });

    expect(view.getByText("Task wait interrupted")).toBeDefined();
    expect(view.queryByText("Checked task status")).toBeNull();
  });

  test("keeps active task counts visible beside interruptions", () => {
    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: {
        results: [
          { status: "interrupted", taskId: "task-1" },
          { status: "running", taskId: "task-2" },
          { status: "queued", taskId: "task-3" },
        ],
      },
    });

    expect(view.getByText("1 task interrupted")).toBeDefined();
    expect(view.getByText(/2 tasks still active/)).toBeDefined();
  });

  test("surfaces call-level task_await failures", () => {
    const view = renderTaskAwaitToolCall({
      status: "failed",
      result: { success: false, error: "Task service unavailable" },
    });

    expect(view.getByText("Task wait failed")).toBeDefined();
    expect(view.getByText("Task service unavailable")).toBeDefined();
  });

  test("shows bash kind and spawn model_intent for a single completed bash task", () => {
    const bashSpawn = createToolMessage({
      toolName: "bash",
      args: {
        script: "./scripts/wait_pr_ready.sh 27330",
        display_name: "PR ready watcher",
        model_intent: "watching PR 27330 until it is ready",
        timeout_secs: 3600,
        run_in_background: true,
      },
      result: {
        success: true,
        output: "Started",
        exitCode: 0,
        wall_duration_ms: 10,
        taskId: "bash:pr-ready-watcher-a1b2",
        backgroundProcessId: "pr-ready-watcher-a1b2",
      },
    });

    const view = renderTaskAwaitToolCall({
      status: "completed",
      args: { task_ids: ["bash:pr-ready-watcher-a1b2"] },
      result: {
        results: [
          {
            status: "completed",
            taskId: "bash:pr-ready-watcher-a1b2",
            title: "PR ready watcher",
            reportMarkdown: "exit 0",
          },
        ],
      },
      taskReportLinking: computeTaskReportLinking([bashSpawn]),
    });

    expect(view.getByText("1 task completed")).toBeDefined();
    expect(view.getByText(/bash · Watching PR 27330 until it is ready/)).toBeDefined();
  });

  test("shows the description of a bash-only spawn for its completed task", () => {
    const bashSpawn = createToolMessage({
      toolName: "bash",
      args: {
        command: "./scripts/wait_pr_ready.sh 27330",
        description: "watching PR 27330 until it is ready",
        async_after_ms: 0,
      },
      result: {
        success: true,
        output: "Started",
        exitCode: 0,
        wall_duration_ms: 10,
        taskId: "bash:watch-a1b2",
        backgroundProcessId: "watch-a1b2",
      },
    });

    // The result has no title, so only the linked spawn can name the task.
    const view = renderTaskAwaitToolCall({
      status: "completed",
      args: { task_ids: ["bash:watch-a1b2"] },
      result: {
        results: [{ status: "completed", taskId: "bash:watch-a1b2", reportMarkdown: "exit 0" }],
      },
      taskReportLinking: computeTaskReportLinking([bashSpawn]),
    });

    expect(view.getByText(/bash · Watching PR 27330 until it is ready/)).toBeDefined();
  });

  test("falls back to the task title when the spawn intent merely restates the command", () => {
    const bashSpawn = createToolMessage({
      toolName: "bash",
      args: {
        script: "git status",
        display_name: "Repo State",
        model_intent: "git status",
        timeout_secs: 30,
        run_in_background: true,
      },
      result: {
        success: true,
        output: "Started",
        exitCode: 0,
        wall_duration_ms: 10,
        taskId: "bash:repo-state-a1b2",
        backgroundProcessId: "repo-state-a1b2",
      },
    });

    const view = renderTaskAwaitToolCall({
      status: "completed",
      args: { task_ids: ["bash:repo-state-a1b2"] },
      result: {
        results: [
          {
            status: "completed",
            taskId: "bash:repo-state-a1b2",
            title: "Repo State",
            reportMarkdown: "exit 0",
          },
        ],
      },
      taskReportLinking: computeTaskReportLinking([bashSpawn]),
    });

    expect(view.getByText(/bash · Repo State/)).toBeDefined();
    expect(view.queryByText(/bash · Git status/)).toBeNull();
  });

  test("falls back to the completed task title when no spawn intent is linked", () => {
    const view = renderTaskAwaitToolCall({
      status: "completed",
      args: { task_ids: ["bash:pr-ready-watcher-a1b2"] },
      result: {
        results: [
          {
            status: "completed",
            taskId: "bash:pr-ready-watcher-a1b2",
            title: "PR ready watcher",
            reportMarkdown: "exit 0",
          },
        ],
      },
    });

    expect(view.getByText(/bash · PR ready watcher/)).toBeDefined();
  });

  test("shows agent type and title for a single completed sub-agent task", () => {
    const taskSpawn = createToolMessage({
      toolName: "task",
      args: {
        agentId: "explore",
        prompt: "Find pagination helpers.",
        title: "Pagination exploration",
        run_in_background: true,
      },
      result: { status: "queued", taskId: "task-1" },
    });

    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: {
        results: [
          {
            status: "completed",
            taskId: "task-1",
            title: "Pagination exploration",
            reportMarkdown: "Report",
          },
        ],
      },
      taskReportLinking: computeTaskReportLinking([taskSpawn]),
    });

    expect(view.getByText(/explore · Pagination exploration/)).toBeDefined();
  });

  test("prefers the spawn title over the sub-agent's own report title", () => {
    const taskSpawn = createToolMessage({
      toolName: "task",
      args: {
        agentId: "explore",
        prompt: "Find pagination helpers.",
        title: "Pagination exploration",
        run_in_background: true,
      },
      result: { status: "queued", taskId: "task-1" },
    });

    const view = renderTaskAwaitToolCall({
      status: "completed",
      result: {
        results: [
          {
            status: "completed",
            taskId: "task-1",
            title: "Pagination Helpers Investigation Complete",
            reportMarkdown: "Report",
          },
        ],
      },
      taskReportLinking: computeTaskReportLinking([taskSpawn]),
    });

    expect(view.getByText(/explore · Pagination exploration/)).toBeDefined();
    expect(view.queryByText(/Investigation Complete/)).toBeNull();
  });

  test("shows each task's kind and intent for multi-task completions", () => {
    const bashSpawn = createToolMessage({
      toolName: "bash",
      args: {
        script: "./scripts/wait_pr_ready.sh 27330",
        display_name: "PR ready watcher",
        model_intent: "watching PR 27330 until it is ready",
        timeout_secs: 3600,
        run_in_background: true,
      },
      result: {
        success: true,
        output: "Started",
        exitCode: 0,
        wall_duration_ms: 10,
        taskId: "bash:pr-ready-watcher-a1b2",
        backgroundProcessId: "pr-ready-watcher-a1b2",
      },
    });
    const taskSpawn = createToolMessage({
      toolName: "task",
      args: {
        agentId: "explore",
        prompt: "Find pagination helpers.",
        title: "Pagination exploration",
        run_in_background: true,
      },
      result: { status: "queued", taskId: "task-1" },
    });

    const view = renderTaskAwaitToolCall({
      status: "completed",
      args: { task_ids: ["bash:pr-ready-watcher-a1b2", "task-1"] },
      result: {
        results: [
          {
            status: "completed",
            taskId: "bash:pr-ready-watcher-a1b2",
            title: "PR ready watcher",
            reportMarkdown: "exit 0",
          },
          {
            status: "completed",
            taskId: "task-1",
            title: "Pagination exploration",
            reportMarkdown: "Report",
          },
        ],
      },
      taskReportLinking: computeTaskReportLinking([bashSpawn, taskSpawn]),
    });

    expect(view.getByText("2 tasks completed")).toBeDefined();
    expect(view.getByText("bash · Watching PR 27330 until it is ready")).toBeDefined();
    expect(view.getByText("explore · Pagination exploration")).toBeDefined();
  });

  test("uses valid legacy agentType for task_await rows when agentId is invalid", () => {
    workspaceContextMock = {
      workspaceMetadata: new Map([
        [
          "task-1",
          {
            id: "task-1",
            name: "agent_explore_task",
            projectName: "project",
            projectPath: "/project",
            runtimeConfig: { type: "local" },
            namedWorkspacePath: "/project/task",
            parentWorkspaceId: "parent-1",
            agentId: "???",
            agentType: "explore",
            taskStatus: "running",
          },
        ],
      ]),
    };

    const view = renderTaskAwaitToolCall();

    fireEvent.click(view.getByLabelText("Waiting for 1 task. Show task wait details"));

    expect(view.getByText("explore")).toBeDefined();
    expect(view.queryByText("???")).toBeNull();
  });
});

const taskListArgs = { statuses: ["reported" as const, "interrupted" as const] };
const TaskListToolCall = getToolComponent("task_list", taskListArgs, undefined);

describe("TaskListToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("shows inactive child cleanup guidance when expanded", () => {
    const note =
      "Keep reusable roles, retitle stale role names with task_retitle, and remove obsolete children with task_remove.";
    const view = render(
      <TooltipProvider>
        <TaskListToolCall args={taskListArgs} status="completed" result={{ tasks: [], note }} />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task_list"));
    expect(view.getByText(note)).toBeDefined();
  });

  test("instance rows show the project basename and activity; other rows are unchanged", () => {
    const instanceArgs = { scope: "instance" as const };
    const InstanceTaskListToolCall = getToolComponent("task_list", instanceArgs, undefined);
    const view = render(
      <TooltipProvider>
        <InstanceTaskListToolCall
          args={instanceArgs}
          status="completed"
          result={{
            tasks: [
              {
                taskId: "ws-release",
                status: "workspace",
                title: "Release cut",
                relationship: "unrelated",
                projectPath: "/home/alice/projects/release-tooling",
                activity: "busy",
                depth: 0,
              },
              {
                taskId: "ws-self",
                status: "workspace",
                title: "Coordinator",
                relationship: "self",
                projectPath: "C:\\Users\\alice\\projects\\mux\\",
                activity: "idle",
                depth: 0,
              },
              // A tree-scope row: no project/activity fields, so no extra text may appear.
              {
                taskId: "task-sib",
                status: "running",
                title: "Reviewer",
                relationship: "sibling",
                depth: 1,
              },
            ],
          }}
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task_list"));
    // Only the last path segment is shown; the full path is noise in a compact row.
    expect(view.getByText("release-tooling")).toBeDefined();
    expect(view.queryByText("/home/alice/projects/release-tooling")).toBeNull();
    // Windows separators and trailing separators still resolve to the project directory.
    expect(view.getByText("mux")).toBeDefined();
    expect(view.getByText("busy")).toBeDefined();
    expect(view.getByText("idle")).toBeDefined();
    expect(view.getAllByText("workspace")).toHaveLength(2);
    expect(view.getByText("running")).toBeDefined();
    expect(view.getByText("sibling")).toBeDefined();
    expect(view.getByText("depth: 1")).toBeDefined();
  });

  test("untitled instance rows fall back to the workspace name; titled and tree rows do not", () => {
    const instanceArgs = { scope: "instance" as const };
    const InstanceTaskListToolCall = getToolComponent("task_list", instanceArgs, undefined);
    const view = render(
      <TooltipProvider>
        <InstanceTaskListToolCall
          args={instanceArgs}
          status="completed"
          result={{
            tasks: [
              {
                taskId: "ws-untitled",
                status: "workspace",
                workspaceName: "feature-login",
                relationship: "unrelated",
                projectPath: "/home/alice/projects/app",
                activity: "idle",
                depth: 0,
              },
              {
                taskId: "ws-titled",
                status: "workspace",
                workspaceName: "release-branch",
                title: "Release cut",
                relationship: "unrelated",
                projectPath: "/home/alice/projects/app",
                activity: "busy",
                depth: 0,
              },
              // Not an instance row (no projectPath): the fallback must not apply.
              {
                taskId: "task-child",
                status: "running",
                workspaceName: "explore_child",
                relationship: "descendant",
                depth: 1,
              },
            ],
          }}
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByText("task_list"));
    expect(view.getByText("feature-login")).toBeDefined();
    expect(view.getByText("Release cut")).toBeDefined();
    expect(view.queryByText("release-branch")).toBeNull();
    expect(view.queryByText("explore_child")).toBeNull();
  });
});

const taskRetitleArgs = { task_id: "child-task", title: "Simplicity Auditor" };
const TaskRetitleToolCall = getToolComponent("task_retitle", taskRetitleArgs, undefined);

describe("TaskRetitleToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("shows the stable task ID and friendly role name", () => {
    const view = render(
      <TooltipProvider>
        <TaskRetitleToolCall
          args={taskRetitleArgs}
          status="completed"
          result={{ status: "retitled", taskId: "child-task", title: "Simplicity Auditor" }}
        />
      </TooltipProvider>
    );

    expect(view.getByText("Simplicity Auditor")).toBeDefined();
    fireEvent.click(view.getByText("task_retitle"));
    expect(view.getByText("child-task")).toBeDefined();
    expect(view.getByText("retitled")).toBeDefined();
  });
});

const taskSendMessageArgs = {
  task_id: "child-task",
  message: "Use the corrected API shape.",
};
const TaskSendMessageToolCall = getToolComponent(
  "task_send_message",
  taskSendMessageArgs,
  undefined
);

describe("TaskSendMessageToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  // The card renders only the send-time result, so a queued label must say when the message
  // dispatches instead of reading as still pending after delivery (#4736).
  test.each([
    ["tool-end", "Queued for next step"],
    ["turn-end", "Queued until turn end"],
    [undefined, "Queued for delivery"],
  ] as const)("labels a queued send by its dispatch mode: %s", (queueDispatchMode, label) => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall
          args={taskSendMessageArgs}
          status="completed"
          result={{
            status: "queued",
            taskId: "child-task",
            ...(queueDispatchMode != null ? { queueDispatchMode } : {}),
          }}
        />
      </TooltipProvider>
    );
    expect(view.getByRole("status").textContent).toBe(label);
  });

  test("shows the guidance and target when expanded", () => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall
          args={taskSendMessageArgs}
          status="completed"
          result={{ status: "queued", taskId: "child-task", queueDispatchMode: "tool-end" }}
        />
      </TooltipProvider>
    );

    fireEvent.click(view.getByRole("button", { name: "Message to agent" }));
    expect(view.getByText("child-task")).toBeDefined();
    expect(view.getByText("Use the corrected API shape.")).toBeDefined();
  });

  test.each([
    { status: "accepted", taskId: "child-task", targetRelation: "ancestor" },
    { status: "reactivated", taskId: "child-task" },
    { status: "queued", taskId: "child-task", targetRelation: "sibling" },
    { status: "not_found", taskId: "child-task" },
    { status: "invalid_scope", taskId: "child-task" },
    { status: "not_active", taskId: "child-task", taskStatus: "reported", error: "Inactive peer" },
    { status: "error", taskId: "child-task", error: "Delivery failed" },
    { status: "refused", taskId: "child-task", reason: "Message already queued" },
    { status: "rate_limited", taskId: "child-task", retryAfterMs: 1200 },
  ] as const)("uses the delivery outcome instead of generic tool completion: $status", (result) => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall args={taskSendMessageArgs} status="completed" result={result} />
      </TooltipProvider>
    );
    const status = view.getByRole("status");
    const sent = result.status === "accepted" || result.status === "reactivated";
    expect(status.className.includes("text-success-text")).toBe(sent);
    expect(status.className.includes("text-danger")).toBe(!sent && result.status !== "queued");
    if (result.error != null) expect(view.getByRole("alert").textContent).toBe(result.error);
    if (result.reason != null) expect(view.getByRole("alert").textContent).toBe(result.reason);
    if (result.targetRelation != null)
      expect(view.getByText(`To ${result.targetRelation}`)).toBeTruthy();
    if (result.retryAfterMs != null) expect(view.getByText("Retry in 2s")).toBeTruthy();
  });

  test("shows transport failures even while collapsed", () => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall
          args={taskSendMessageArgs}
          status="failed"
          result={{ success: false, error: "Connection lost" }}
        />
      </TooltipProvider>
    );
    expect(view.getByRole("alert").textContent).toBe("Connection lost");
    expect(
      view.getByRole("button", { name: "Message to agent" }).getAttribute("aria-expanded")
    ).toBe("false");
  });

  test("opens the recipient workspace without toggling the message", () => {
    const workspace = createWorkspaceMetadata({ id: "child-task", title: "Reviewer" });
    const select = mock(() => undefined);
    workspaceContextMock = {
      workspaceMetadata: new Map([[workspace.id, workspace]]),
      setSelectedWorkspace: select,
    };
    try {
      const view = render(
        <TooltipProvider>
          <TaskSendMessageToolCall
            args={taskSendMessageArgs}
            status="completed"
            result={{ status: "reactivated", taskId: "child-task" }}
          />
        </TooltipProvider>
      );
      fireEvent.click(view.getByRole("button", { name: "child-task" }));
      expect(select).toHaveBeenCalledWith(workspace);
      expect(
        view.getByRole("button", { name: "Message to Reviewer" }).getAttribute("aria-expanded")
      ).toBe("false");
    } finally {
      workspaceContextMock = null;
    }
  });

  test.each(
    [
      "legacy output",
      42,
      true,
      [],
      { status: "refused", reason: {} },
      { status: "constructor" },
    ].map((result) => ({ result }))
  )("keeps malformed persisted message results renderable: %j", ({ result }) => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall args={taskSendMessageArgs} result={result} status="completed" />
      </TooltipProvider>
    );
    expect(view.getByRole("status").className).not.toContain("text-success-text");
    fireEvent.click(view.getByRole("button", { name: "Message to agent" }));
    expect(view.getByText(taskSendMessageArgs.message)).toBeTruthy();
  });

  test("does not render unvalidated fields carried beside a transport error", () => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall
          args={taskSendMessageArgs}
          status="failed"
          result={{
            success: false,
            error: "Connection lost",
            status: "refused",
            reason: {},
            targetRelation: {},
          }}
        />
      </TooltipProvider>
    );
    expect(view.getByRole("alert").textContent).toBe("Connection lost");
  });

  test.each([
    { ok: true, expectedStatus: "redacted" },
    { ok: false, expectedStatus: "failed" },
  ] as const)(
    "renders compacted communication history without inventing delivery: $ok",
    ({ ok, expectedStatus }) => {
      const message = createMuxMessage("compacted", "assistant", "", undefined, [
        {
          type: "dynamic-tool",
          toolCallId: "execution",
          toolName: "code_execution",
          input: { code: "// Send updates" },
          state: "output-available",
          output: {
            success: true,
            toolCalls: [
              {
                toolName: "task_send_message",
                args: taskSendMessageArgs,
                ok,
                bytes: 64,
                duration_ms: 1,
              },
              {
                toolName: "agent_report",
                args: { reportMarkdown: "Preserved findings" },
                ok,
                bytes: 32,
                duration_ms: 1,
              },
            ],
          },
        },
      ]);
      const row = buildDisplayedMessagesForMessage({
        message,
        hasActiveStream: false,
        isContextBoundaryMessage: () => false,
      }).find((part) => part.type === "tool");
      if (row?.type !== "tool" || !row.nestedCalls) throw new Error("Expected nested tool calls");
      const view = render(
        <TooltipProvider>
          <NestedToolsContainer
            calls={row.nestedCalls.map((call) => ({ ...call, input: call.input }))}
          />
        </TooltipProvider>
      );
      const statuses = view.getAllByRole("status");
      expect(statuses).toHaveLength(2);
      for (const status of statuses) {
        expect(status.className).not.toContain("text-success-text");
        expect(status.className.includes("text-danger")).toBe(expectedStatus === "failed");
        expect(status.textContent).not.toContain("Result unavailable");
      }
      expect(view.getByText("Preserved findings")).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Message to agent" }));
      expect(view.getByRole("region", { name: "Message content" }).textContent).toBe(
        taskSendMessageArgs.message
      );
    }
  );

  test.each([null, undefined, { type: "json", value: null }].map((result) => ({ result })))(
    "does not claim delivery for a missing completed result: %j",
    ({ result }) => {
      const view = render(
        <TooltipProvider>
          <TaskSendMessageToolCall args={taskSendMessageArgs} result={result} status="completed" />
        </TooltipProvider>
      );
      expect(view.getByRole("status").className).not.toContain("text-success-text");
      expect(view.getByRole("status").textContent).toBe("Result unavailable");
    }
  );

  test.each([
    { status: "pending", label: "Pending" },
    { status: "executing", label: "Sending…" },
    { status: "failed", label: "Not sent" },
    { status: "interrupted", label: "Interrupted" },
  ] as const)("preserves lifecycle status without a result: $status", ({ status, label }) => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall args={taskSendMessageArgs} result={null} status={status} />
      </TooltipProvider>
    );
    expect(view.getByRole("status").textContent).toBe(label);
  });

  test("shows SDK-wrapped blocking errors", () => {
    const view = render(
      <TooltipProvider>
        <TaskSendMessageToolCall
          args={taskSendMessageArgs}
          status="completed"
          result={{
            type: "json",
            value: { error: "Wrapped blocking error" },
          }}
        />
      </TooltipProvider>
    );
    // Normalization (toolUtils.test.ts) maps the wrapped bare error; the card must use it.
    expect(view.getByRole("alert").textContent).toBe("Wrapped blocking error");
    expect(view.getByRole("status").className).toContain("text-danger");
  });
});

const taskTerminateArgs = { task_ids: ["wfr_x"] };
const TaskTerminateToolCall = getToolComponent("task_terminate", taskTerminateArgs, undefined);

describe("TaskTerminateToolCall", () => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;

    globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
    globalThis.document = globalThis.window.document;
  });

  afterEach(() => {
    workspaceContextMock = null;
    cleanup();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  test("summarizes interrupted workflow runs and reveals the note when expanded", () => {
    const note = "Workflow run interrupted durably; resume it with workflow_resume.";
    const view = render(
      <TooltipProvider>
        <TaskTerminateToolCall
          args={taskTerminateArgs}
          status="completed"
          result={{ results: [{ status: "interrupted", taskId: "wfr_x", note }] }}
        />
      </TooltipProvider>
    );

    // Interrupted workflow runs are a successful outcome, not a still-pending termination.
    expect(view.getByText("1 interrupted")).toBeDefined();
    expect(view.queryByText("1 to terminate")).toBeNull();
    expect(view.queryByText(note)).toBeNull();

    fireEvent.click(view.getByText("task_terminate"));

    expect(view.getByText(note)).toBeDefined();
    const badge = view.getByText("interrupted");
    expect(badge.className).toContain("text-interrupted");
  });
});
