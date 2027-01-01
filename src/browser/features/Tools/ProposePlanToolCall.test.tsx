import type { ComponentProps, ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { installDom } from "../../../../tests/ui/dom";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { workspaceStore } from "@/browser/stores/WorkspaceStore";

import { APIContext, APIProvider, type APIClient } from "@/browser/contexts/API";
import * as WorkspaceContextModule from "@/browser/contexts/WorkspaceContext";
import * as UseOpenInEditorModule from "@/browser/hooks/useOpenInEditor";
import * as UseReviewsModule from "@/browser/hooks/useReviews";
import * as UseStartHereModule from "@/browser/hooks/useStartHere";
import * as DiffRendererModule from "@/browser/features/Shared/DiffRenderer";
import * as ReviewTypesModule from "@/common/types/review";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import { AgentProvider } from "@/browser/contexts/AgentContext";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";
import { setAutoRoutingChoice } from "@/browser/utils/modelChange";
import {
  getPendingAiSelection,
  getWorkspaceAgentId,
  markAiSelectionIntent,
  resetAiSelectionIntentForTests,
  setWorkspaceAiMetadata,
} from "@/browser/utils/aiSelectionIntent";
import type { ThinkingLevel } from "@/common/types/thinking";
import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import {
  createTestApiClient,
  createTestConfig,
  type TestClientConfig,
  resetTestExperiments,
  setTestAgentAiDefaults,
  setTestExperiment,
} from "@/browser/testUtils";
import { getAppConfigStore } from "@/browser/stores/AppConfigStore";
import { DEFAULT_TASK_SETTINGS } from "@/common/types/tasks";
import { CUSTOM_EVENTS, createCustomEvent } from "@/common/constants/events";

import { ProposePlanToolCall } from "./ProposePlanToolCall";

type SendMessageArgs = Parameters<APIClient["workspace"]["sendMessage"]>[0];

type GetPlanContentResult =
  | { success: true; data: { content: string; path: string } }
  | { success: false; error: string };

type ResultVoid = { success: true; data: undefined } | { success: false; error: string };

type GetConfigResult = TestClientConfig;

interface MockApi {
  config: {
    getConfig: () => Promise<GetConfigResult>;
  };
  workspace: {
    getPlanContent: () => Promise<GetPlanContentResult>;
    replaceChatHistory: (args: {
      workspaceId: string;
      summaryMessage: unknown;
      mode?: "destructive" | "append-compaction-boundary" | null;
      deletePlanFile?: boolean;
    }) => Promise<ResultVoid>;
    sendMessage: (args: SendMessageArgs) => ReturnType<APIClient["workspace"]["sendMessage"]>;
  };
}

let mockApi: MockApi | null = null;

let startHereCalls: Array<{
  workspaceId: string | undefined;
  content: string;
  isCompacted: boolean;
  options: { deletePlanFile?: boolean; sourceAgentId?: string } | undefined;
}> = [];

let selectableDiffRendererCalls: Array<{ filePath?: string }> = [];

// Selected workspace reported by the optional workspace context; null means no context (the
// VS Code webview has none).
let selectedWorkspaceIdForTest: string | null = null;

const useStartHereMock = mock(
  (
    workspaceId: string | undefined,
    content: string,
    isCompacted: boolean,
    options?: { deletePlanFile?: boolean; sourceAgentId?: string }
  ) => {
    startHereCalls.push({ workspaceId, content, isCompacted, options });
    return {
      openModal: () => undefined,
      isStartingHere: false,
      buttonLabel: "Start Here",
      buttonEmoji: "",
      disabled: false,
      modal: null,
    };
  }
);

const actualUseStartHereModule = { ...UseStartHereModule };
const actualUseOpenInEditorModule = { ...UseOpenInEditorModule };
const actualWorkspaceContextModule = { ...WorkspaceContextModule };
const actualUseReviewsModule = { ...UseReviewsModule };
const actualDiffRendererModule = { ...DiffRendererModule };
const actualReviewTypesModule = { ...ReviewTypesModule };

async function installProposePlanModuleMocks() {
  await mock.module("@/browser/hooks/useStartHere", () => ({
    ...actualUseStartHereModule,
    useStartHere: useStartHereMock,
  }));
  await mock.module("@/browser/hooks/useOpenInEditor", () => ({
    ...actualUseOpenInEditorModule,
    useOpenInEditor: () => () => Promise.resolve({ success: true } as const),
  }));
  await mock.module("@/browser/contexts/WorkspaceContext", () => ({
    ...actualWorkspaceContextModule,
    useWorkspaceContext: () => ({
      workspaceMetadata: new Map<string, { runtimeConfig?: unknown }>(),
    }),
    useOptionalWorkspaceContext: () =>
      selectedWorkspaceIdForTest === null
        ? null
        : {
            workspaceMetadata: new Map<string, { runtimeConfig?: unknown }>(),
            selectedWorkspace: { workspaceId: selectedWorkspaceIdForTest },
          },
  }));
  await mock.module("@/browser/hooks/useReviews", () => ({
    ...actualUseReviewsModule,
    useReviews: () => ({
      reviews: [],
      pendingCount: 0,
      attachedCount: 0,
      checkedCount: 0,
      attachedReviews: [],
      addReview: (data: unknown) => ({
        id: "test-review",
        data,
        status: "attached" as const,
        createdAt: Date.now(),
      }),
      attachReview: () => undefined,
      detachReview: () => undefined,
      attachAllPending: () => undefined,
      detachAllAttached: () => undefined,
      checkReview: () => undefined,
      uncheckReview: () => undefined,
      removeReview: () => undefined,
      updateReviewNote: () => undefined,
      clearChecked: () => undefined,
      clearAll: () => undefined,
      getReview: () => undefined,
    }),
  }));
  await mock.module("@/browser/features/Shared/DiffRenderer", () => ({
    ...actualDiffRendererModule,
    SelectableDiffRenderer: (props: { filePath?: string }) => {
      selectableDiffRendererCalls.push({ filePath: props.filePath });
      return <div data-testid="selectable-diff-renderer" data-filepath={props.filePath ?? ""} />;
    },
  }));
  await mock.module("@/common/types/review", () => ({
    ...actualReviewTypesModule,
    isPlanFilePath: (filePath: string) => /[/\\]plans[/\\]/.test(filePath),
    normalizePlanFilePath: (filePath: string) => {
      const normalizedPath = filePath.replace(/\\/g, "/");
      const tildeMuxMatch = /^~\/\.mux\/plans\/(.+)$/.exec(normalizedPath);
      if (tildeMuxMatch?.[1]) {
        return `.mux/plans/${tildeMuxMatch[1]}`;
      }

      return normalizedPath;
    },
  }));
}

async function restoreProposePlanModuleMocks() {
  // Bun's mock.module() has no disposer, and mock.restore() does not undo module mocks.
  // Restore real exports so this test's renderer stubs do not leak into review suites.
  await mock.module("@/browser/hooks/useStartHere", () => actualUseStartHereModule);
  await mock.module("@/browser/hooks/useOpenInEditor", () => actualUseOpenInEditorModule);
  await mock.module("@/browser/contexts/WorkspaceContext", () => actualWorkspaceContextModule);
  await mock.module("@/browser/hooks/useReviews", () => actualUseReviewsModule);
  await mock.module("@/browser/features/Shared/DiffRenderer", () => actualDiffRendererModule);
  await mock.module("@/common/types/review", () => actualReviewTypesModule);
}

const WORKSPACE_ID = "ws-123";
const PLAN_PATH = "~/.mux/plans/demo/ws-123.md";
const PLAN_CONTENT = "# My Plan\n\nDo the thing.";

const DEFAULT_CONFIG: GetConfigResult = createTestConfig({
  taskSettings: { ...DEFAULT_TASK_SETTINGS, maxParallelAgentTasks: 3, maxTaskNestingDepth: 3 },
});

function createTestAgent(
  id: string,
  name: string,
  model: string,
  thinkingLevel: NonNullable<AgentDefinitionDescriptor["aiDefaults"]>["thinkingLevel"]
): AgentDefinitionDescriptor {
  return {
    id,
    name,
    scope: "built-in",
    uiSelectable: true,
    subagentRunnable: true,
    aiDefaults: { model, thinkingLevel },
  };
}

const TEST_AGENTS = [
  createTestAgent("exec", "Exec", "openai:gpt-5.2", "low"),
  createTestAgent("plan", "Plan", "anthropic:claude-sonnet-4-5", "high"),
];

const noop = () => {
  // intentional noop for tests
};

function wrapToolCall(content: JSX.Element, agentId = "plan", agentSelectionLocked = false) {
  return (
    <AgentProvider
      value={{
        isAgentSelectionLocked: agentSelectionLocked,
        agentId,
        setAgentId: noop,
        currentAgent: TEST_AGENTS.find((entry) => entry.id === agentId),
        agents: TEST_AGENTS,
        loaded: true,
        loadFailed: false,
        refresh: () => Promise.resolve(),
        refreshing: false,
      }}
    >
      <TooltipProvider>{content}</TooltipProvider>
    </AgentProvider>
  );
}

// Inject the client through the real provider: a module mock of contexts/API is process-wide
// and leaks into later-evaluated suites. The wrapper reads mockApi at render time (tests assign
// it after beforeEach) and view.rerender() keeps it. A null mockApi means no backend client.
function ApiWrapper(props: { children: ReactNode }) {
  if (mockApi === null) {
    return (
      <APIContext.Provider
        value={{
          status: "connecting",
          api: null,
          error: null,
          authenticate: () => undefined,
          retry: () => undefined,
        }}
      >
        {props.children}
      </APIContext.Provider>
    );
  }
  return <APIProvider client={createTestApiClient(mockApi)}>{props.children}</APIProvider>;
}

function renderToolCall(content: JSX.Element, agentId = "plan") {
  return render(wrapToolCall(content, agentId), { wrapper: ApiWrapper });
}

type ProposePlanProps = ComponentProps<typeof ProposePlanToolCall>;

function createMockApi(
  overrides: {
    config?: GetConfigResult;
    getPlanContent?: MockApi["workspace"]["getPlanContent"];
    replaceChatHistory?: MockApi["workspace"]["replaceChatHistory"];
    sendMessage?: MockApi["workspace"]["sendMessage"];
  } = {}
): MockApi {
  return {
    // APIProvider connects AppConfigStore, whose fetch must keep the agent defaults and
    // experiments a test seeded.
    config: {
      getConfig: () =>
        Promise.resolve(
          overrides.config ?? {
            ...DEFAULT_CONFIG,
            agentAiDefaults: getAppConfigStore().getSnapshot()?.agentAiDefaults ?? {},
            experiments: getAppConfigStore().getSnapshot()?.experiments ?? {},
          }
        ),
    },
    workspace: {
      getPlanContent:
        overrides.getPlanContent ??
        (() =>
          Promise.resolve({
            success: true,
            data: { content: PLAN_CONTENT, path: PLAN_PATH },
          })),
      replaceChatHistory:
        overrides.replaceChatHistory ?? (() => Promise.resolve({ success: true, data: undefined })),
      sendMessage: overrides.sendMessage ?? (() => Promise.resolve({ success: true, data: {} })),
    },
  };
}

function renderPlanToolCall(props: Partial<ProposePlanProps> = {}, agentId?: string) {
  return renderToolCall(
    <ProposePlanToolCall args={{}} workspaceId={WORKSPACE_ID} isLatest={false} {...props} />,
    agentId
  );
}

function renderCompletedPlan(props: Partial<ProposePlanProps> = {}) {
  return renderPlanToolCall({
    status: "completed",
    result: { success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT },
    isLatest: true,
    ...props,
  });
}

function startInPlanMode(
  workspaceId = WORKSPACE_ID,
  model?: string,
  thinkingLevel: ThinkingLevel = "off"
) {
  setWorkspaceAiMetadata(workspaceId, {
    agentId: "plan",
    ...(model ? { aiSettingsByAgent: { plan: { model, thinkingLevel } } } : {}),
  });
}

function recordSendMessage(calls: SendMessageArgs[]): MockApi["workspace"]["sendMessage"] {
  return (args) => {
    calls.push(args);
    return Promise.resolve({ success: true, data: {} });
  };
}

function expectSingleQuoteRoot(view: { container: HTMLElement }, text: string) {
  const quoteRoots = Array.from(
    view.container.querySelectorAll<HTMLElement>("[data-transcript-quote-root]")
  );
  expect(quoteRoots).toHaveLength(1);
  expect(
    quoteRoots.find((element) => element.getAttribute("data-transcript-quote-text") === text)
  ).toBeDefined();
}

describe("ProposePlanToolCall", () => {
  let cleanupDom: (() => void) | null = null;
  // Plan sends go through the transcript mutation barrier, which reads the singleton store's
  // caught-up flag through the exported `workspaceStore` wrapper. Pin it open by default;
  // barrier tests flip it through this spy. (Spying on the wrapper, not the raw instance,
  // survives sibling suites that overlay `useWorkspaceStoreRaw` with a Proxy.)
  let transcriptCaughtUp = true;
  let barrierSpy: { mockRestore: () => void } | null = null;

  afterAll(async () => {
    await restoreProposePlanModuleMocks();
  });

  beforeEach(async () => {
    startHereCalls = [];
    selectableDiffRendererCalls = [];
    selectedWorkspaceIdForTest = null;
    mockApi = null;
    transcriptCaughtUp = true;
    barrierSpy = spyOn(workspaceStore, "isWorkspaceTranscriptCaughtUp").mockImplementation(
      () => transcriptCaughtUp
    );
    cleanupDom = installDom();
    await installProposePlanModuleMocks();
  });

  afterEach(async () => {
    resetTestExperiments();
    resetAiSelectionIntentForTests();
    setTestAgentAiDefaults(undefined);
    cleanup();
    await restoreProposePlanModuleMocks();
    barrierSpy?.mockRestore();
    barrierSpy = null;
    mock.restore();
    cleanupDom?.();
    cleanupDom = null;
  });

  test("does not claim plan is in chat when Start Here content is a placeholder", () => {
    renderPlanToolCall({ result: { success: true, planPath: PLAN_PATH } });

    const startHere = startHereCalls.at(-1);
    expect(startHere?.content).toContain("*Plan saved to");
    expect(startHere?.content).not.toContain("Note: This chat already contains the full plan");
    expect(startHere?.content).toContain("Read the plan file below");
  });
  test("keeps plan file on disk and includes plan path note in Start Here content", () => {
    renderPlanToolCall({
      // Old-format chat history may include planContent; this is the easiest path to
      // ensure the rendered Start Here message includes the full plan + the path note.
      result: { success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT },
    });

    const startHere = startHereCalls.at(-1);
    expect(startHere?.options).toEqual({ sourceAgentId: "plan" });
    expect(startHere?.isCompacted).toBe(false);

    // The Start Here message should explicitly tell the user the plan file remains on disk.
    expect(startHere?.content).toContain("*Plan file preserved at:*");
    expect(startHere?.content).toContain("Note: This chat already contains the full plan");
    expect(startHere?.content).toContain(PLAN_PATH);
  });

  test.each([
    ["shows", true],
    ["hides", false],
  ])("%s Annotate button based on latest completed plan state", (verb, isLatest) => {
    const view = renderCompletedPlan({ isLatest });
    const button = view.queryByRole("button", { name: "Annotate" });

    if (verb === "shows") expect(button).not.toBeNull();
    else expect(button).toBeNull();
  });

  test("hides Annotate button while latest plan call is still executing", async () => {
    let getPlanContentCalls = 0;

    mockApi = createMockApi({
      getPlanContent: () => {
        getPlanContentCalls += 1;
        return Promise.resolve({
          success: true,
          data: { content: PLAN_CONTENT, path: PLAN_PATH },
        });
      },
    });

    const view = renderPlanToolCall({ status: "executing", isLatest: true });

    await waitFor(() => expect(getPlanContentCalls).toBe(1));
    expect(view.queryByRole("button", { name: "Annotate" })).toBeNull();
  });

  test("passes normalized plan path to annotation view", () => {
    const view = renderCompletedPlan();

    fireEvent.click(view.getByRole("button", { name: "Annotate" }));

    const renderer = view.getByTestId("selectable-diff-renderer");
    expect(renderer.getAttribute("data-filepath")).toBe(".mux/plans/demo/ws-123.md");
    expect(selectableDiffRendererCalls[selectableDiffRendererCalls.length - 1]?.filePath).toBe(
      ".mux/plans/demo/ws-123.md"
    );
  });

  test("hides Annotate button when completed propose_plan result is an error", async () => {
    // Fresh plan content from disk still renders for the latest card; Annotate must stay hidden.
    mockApi = createMockApi();

    const view = renderPlanToolCall({
      status: "completed",
      result: { success: false, error: "failed to generate plan" },
      isLatest: true,
    });

    await waitFor(() => expectSingleQuoteRoot(view, PLAN_CONTENT));
    expect(view.queryByRole("button", { name: "Annotate" })).toBeNull();
  });

  test("keeps latest plan content in memory only: placeholder after reload, instant on remount", async () => {
    // Own workspace ID: the in-memory cache is module-level and outlives other tests' renders.
    const workspaceId = "ws-plan-cache";
    const props: Partial<ProposePlanProps> = {
      workspaceId,
      status: "completed",
      result: { success: true, planPath: PLAN_PATH },
      isLatest: true,
    };
    let resolveFirstFetch: ((result: GetPlanContentResult) => void) | undefined;
    mockApi = createMockApi({
      getPlanContent: () =>
        new Promise<GetPlanContentResult>((resolve) => {
          resolveFirstFetch = resolve;
        }),
    });

    // Reload case (empty cache): placeholder until the backend fetch resolves.
    const firstView = renderPlanToolCall(props);
    expectSingleQuoteRoot(firstView, `*Plan saved to ${PLAN_PATH}*`);
    await waitFor(() => expect(resolveFirstFetch).toBeDefined());
    resolveFirstFetch?.({ success: true, data: { content: PLAN_CONTENT, path: PLAN_PATH } });
    await waitFor(() => expectSingleQuoteRoot(firstView, PLAN_CONTENT));
    for (let index = 0; index < window.localStorage.length; index++) {
      expect(window.localStorage.key(index)).not.toStartWith("planContent:");
    }
    firstView.unmount();

    // Remount (e.g. switching back to the workspace): the fetched content paints immediately,
    // before the refetch (which never resolves here) returns.
    mockApi = createMockApi({ getPlanContent: () => new Promise<GetPlanContentResult>(noop) });
    expectSingleQuoteRoot(renderPlanToolCall(props), PLAN_CONTENT);
  });

  test("annotate mode and raw mode are mutually exclusive", () => {
    const view = renderCompletedPlan();

    fireEvent.click(view.getByRole("button", { name: "Annotate" }));
    expect(view.getByRole("button", { name: "Exit Annotate" })).toBeDefined();
    expect(view.getByTestId("plan-annotation-view")).toBeDefined();

    fireEvent.click(view.getByRole("button", { name: "Show Text" }));
    expect(view.queryByTestId("plan-annotation-view")).toBeNull();
    expect(view.container.querySelector("pre")).not.toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Annotate" }));
    expect(view.getByRole("button", { name: "Exit Annotate" })).toBeDefined();
    expect(view.getByTestId("plan-annotation-view")).toBeDefined();
    expect(view.container.querySelector("pre")).toBeNull();
  });

  test("exposes the plan body as an explicit transcript quote root", () => {
    expectSingleQuoteRoot(renderCompletedPlan(), PLAN_CONTENT);
  });

  test("keeps the plan transcript quote root in ephemeral previews", () => {
    const planContent = "# Preview Plan\n\nShip it.";
    const view = renderToolCall(
      <ProposePlanToolCall
        args={{}}
        status="completed"
        content={planContent}
        path={PLAN_PATH}
        workspaceId={WORKSPACE_ID}
        isEphemeralPreview={true}
      />
    );

    expectSingleQuoteRoot(view, planContent);
  });

  test("does not toggle annotate mode with Shift+A in ephemeral previews", () => {
    const view = renderToolCall(
      <>
        <ProposePlanToolCall
          args={{}}
          status="completed"
          content="# My Plan\n\nDo the thing."
          path={PLAN_PATH}
          workspaceId={WORKSPACE_ID}
          isEphemeralPreview={true}
        />
        <ProposePlanToolCall
          args={{}}
          status="completed"
          content="# Another Plan\n\nDo the other thing."
          path={PLAN_PATH}
          workspaceId={WORKSPACE_ID}
          isEphemeralPreview={true}
        />
      </>
    );

    expect(view.getAllByRole("button", { name: "Annotate" }).length).toBe(2);

    fireEvent.keyDown(document, { key: "a", shiftKey: true });

    expect(view.queryByRole("button", { name: "Exit Annotate" })).toBeNull();
    expect(view.getAllByRole("button", { name: "Annotate" }).length).toBe(2);
  });

  test("a sub-agent's plan offers no Implement, since its agent stays pinned", () => {
    mockApi = createMockApi();
    const view = render(
      wrapToolCall(
        <ProposePlanToolCall
          args={{}}
          workspaceId={WORKSPACE_ID}
          status="completed"
          result={{ success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT }}
          isLatest={true}
        />,
        "plan",
        true
      ),
      { wrapper: ApiWrapper }
    );

    expect(view.queryByRole("button", { name: "Implement" })).toBeNull();
    expect(view.queryByRole("button", { name: "Continue in Auto" })).toBeNull();
  });

  test("switches to exec and sends a message when clicking Implement", async () => {
    const execModel = "openai:gpt-5.2";
    const execThinking = "low";

    startInPlanMode(WORKSPACE_ID, "anthropic:claude-sonnet-4-5", "high");
    setTestAgentAiDefaults({
      exec: { modelString: execModel, thinkingLevel: execThinking },
    });

    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });

    const view = renderCompletedPlan();

    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(sendMessageCalls[0]?.message).toBe("Implement the plan");
    expect(sendMessageCalls[0]?.options.agentId).toBe("exec");
    expect(sendMessageCalls[0]?.options.model).toBe(execModel);
    expect(sendMessageCalls[0]?.options.thinkingLevel).toBe(execThinking);
    // Both explicit choices opt out of composer Auto, per dimension.
    expect(sendMessageCalls[0]?.options.autoModelRouting).toBe(false);
    expect(sendMessageCalls[0]?.options.autoThinkingLevel).toBe(false);

    // Clicking Implement should switch the workspace agent to exec.
    expect(getWorkspaceAgentId(WORKSPACE_ID)).toBe("exec");
  });

  test("Implement sends the unsent Exec pick and ends it once it is saved", async () => {
    const pickedModel = "openai:gpt-5.2-pro";
    // Picked while Exec was the agent, then the workspace switched to Plan.
    markAiSelectionIntent(WORKSPACE_ID, "model", pickedModel);
    startInPlanMode(WORKSPACE_ID, "anthropic:claude-sonnet-4-5", "high");

    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
    const view = renderCompletedPlan();
    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(sendMessageCalls[0]?.options.model).toBe(pickedModel);
    setWorkspaceAiMetadata(WORKSPACE_ID, {
      agentId: "exec",
      aiSettingsByAgent: { exec: { model: pickedModel, thinkingLevel: "high" } },
    });
    await waitFor(() =>
      expect(getPendingAiSelection(WORKSPACE_ID, "exec", "model")).toBeUndefined()
    );
    // The handoff's agent pick ended with the save too, so a later agent change applies.
    setWorkspaceAiMetadata(WORKSPACE_ID, { agentId: "plan" });
    expect(getWorkspaceAgentId(WORKSPACE_ID)).toBe("plan");
  });

  test("Implement keeps the exec model when the composer has Auto routing selected", async () => {
    // Same model in plan and exec: the agent switch persists nothing, so only the send can
    // drop the Auto flag.
    const execModel = "openai:gpt-5.2";
    startInPlanMode(WORKSPACE_ID, execModel, "high");
    setTestAgentAiDefaults({ exec: { modelString: execModel } });
    setTestExperiment(EXPERIMENT_IDS.AUTO_MODEL_ROUTING, true);
    setAutoRoutingChoice(WORKSPACE_ID, "model", true);

    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });

    const view = renderCompletedPlan();
    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(sendMessageCalls[0]?.options.model).toBe(execModel);
    expect(sendMessageCalls[0]?.options.autoModelRouting).not.toBe(true);
  });

  test("Implement sends unrouted but saves exec's Auto default for its later sends", async () => {
    const execModel = "openai:gpt-5.2";
    startInPlanMode(WORKSPACE_ID, "anthropic:claude-sonnet-4-5", "high");
    setTestAgentAiDefaults({
      exec: { modelString: execModel, autoModelRouting: true, autoThinkingLevel: true },
    });
    setTestExperiment(EXPERIMENT_IDS.AUTO_MODEL_ROUTING, true);

    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });

    const view = renderCompletedPlan();
    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(sendMessageCalls[0]?.options.model).toBe(execModel);
    expect(sendMessageCalls[0]?.options.autoModelRouting).toBe(false);
    expect(sendMessageCalls[0]?.options.autoThinkingLevel).toBe(false);
    expect(sendMessageCalls[0]?.options.savedAutoRouting).toEqual({
      model: true,
      thinkingLevel: true,
    });
  });

  test("uses workspace-by-agent override for Implement when exec defaults inherit", async () => {
    const execWorkspaceModel = "openai:gpt-5.2-pro";
    const execWorkspaceThinking = "medium";

    setTestAgentAiDefaults({});
    setWorkspaceAiMetadata(WORKSPACE_ID, {
      agentId: "plan",
      aiSettingsByAgent: {
        plan: { model: "anthropic:claude-sonnet-4-5", thinkingLevel: "high" },
        exec: { model: execWorkspaceModel, thinkingLevel: execWorkspaceThinking },
      },
    });

    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });

    const view = renderCompletedPlan();

    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(sendMessageCalls[0]?.options.agentId).toBe("exec");
    expect(sendMessageCalls[0]?.options.model).toBe(execWorkspaceModel);
    expect(sendMessageCalls[0]?.options.thinkingLevel).toBe(execWorkspaceThinking);
  });

  test("replaces chat history before implementing when setting enabled", async () => {
    startInPlanMode();

    const calls: Array<"replaceChatHistory" | "sendMessage"> = [];
    const replaceChatHistoryCalls: Array<
      Parameters<MockApi["workspace"]["replaceChatHistory"]>[0]
    > = [];
    const sendMessageCalls: SendMessageArgs[] = [];

    mockApi = createMockApi({
      config: {
        ...DEFAULT_CONFIG,
        taskSettings: {
          ...DEFAULT_CONFIG.taskSettings,
          proposePlanImplementReplacesChatHistory: true,
        },
      },
      replaceChatHistory: (args) => {
        calls.push("replaceChatHistory");
        replaceChatHistoryCalls.push(args);
        return Promise.resolve({ success: true, data: undefined });
      },
      sendMessage: (args) => {
        calls.push("sendMessage");
        sendMessageCalls.push(args);
        return Promise.resolve({ success: true, data: {} });
      },
    });

    const view = renderCompletedPlan();

    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() => expect(sendMessageCalls.length).toBe(1));
    expect(replaceChatHistoryCalls.length).toBe(1);
    expect(calls).toEqual(["replaceChatHistory", "sendMessage"]);

    const replaceArgs = replaceChatHistoryCalls[0];
    expect(replaceArgs?.deletePlanFile).toBe(false);
    expect(replaceArgs?.mode).toBe("append-compaction-boundary");

    const summaryMessage = replaceArgs?.summaryMessage as {
      role?: string;
      metadata?: { agentId?: string };
      parts?: Array<{ type?: string; text?: string }>;
    };

    expect(summaryMessage.role).toBe("assistant");
    expect(summaryMessage.parts?.[0]?.text).toContain(
      "Note: This chat already contains the full plan"
    );
    expect(summaryMessage.metadata?.agentId).toBe("plan");
    expect(summaryMessage.parts?.[0]?.text).toContain("*Plan file preserved at:*");
    expect(summaryMessage.parts?.[0]?.text).toContain(PLAN_PATH);
  });

  test("disables Implement while the transcript is not caught up", async () => {
    startInPlanMode();
    transcriptCaughtUp = false;
    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });

    const view = renderCompletedPlan();

    const implement = view.getByRole("button", { name: "Implement" }) as HTMLButtonElement;
    expect(implement.disabled).toBe(true);
    fireEvent.click(implement);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendMessageCalls).toHaveLength(0);
  });

  test("refuses Implement when the barrier closes before dispatch", async () => {
    startInPlanMode();
    const sendMessageCalls: SendMessageArgs[] = [];
    let configReads = 0;
    let closeBarrierOnConfigRead = true;
    mockApi = createMockApi({
      sendMessage: recordSendMessage(sendMessageCalls),
    });
    // The click passes the render-time gate; the transcript stops being current during the
    // config read that precedes the send, so the dispatch-time re-check must refuse.
    mockApi.config.getConfig = () => {
      configReads += 1;
      if (closeBarrierOnConfigRead) {
        transcriptCaughtUp = false;
      }
      return Promise.resolve(DEFAULT_CONFIG);
    };

    const planElement = (
      <ProposePlanToolCall
        args={{}}
        workspaceId={WORKSPACE_ID}
        status="completed"
        result={{ success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT }}
        isLatest
      />
    );
    const view = renderToolCall(planElement);
    const implement = view.getByRole("button", { name: "Implement" }) as HTMLButtonElement;
    expect(implement.disabled).toBe(false);
    fireEvent.click(implement);

    await waitFor(() => expect(configReads).toBe(1));
    // Let the handler's remaining microtasks settle before asserting nothing was sent.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendMessageCalls).toHaveLength(0);

    // Control: with the barrier open again the same click path dispatches. The spy flip does
    // not notify the store, so re-render to re-read the render-time gate.
    transcriptCaughtUp = true;
    closeBarrierOnConfigRead = false;
    view.rerender(wrapToolCall(planElement));
    const implementAgain = view.getByRole("button", { name: "Implement" }) as HTMLButtonElement;
    expect(implementAgain.disabled).toBe(false);
    fireEvent.click(implementAgain);
    await waitFor(() => expect(sendMessageCalls).toHaveLength(1));
    expect(sendMessageCalls[0]?.message).toBe("Implement the plan");
  });

  test("shows a rejected Implement send in the card", async () => {
    startInPlanMode();
    let sends = 0;
    mockApi = createMockApi({
      sendMessage: () => {
        sends += 1;
        return Promise.resolve({
          success: false,
          error: { type: "invalid_model_string", message: "Model openai:gpt-5.2 is not allowed" },
        });
      },
    });

    const view = renderCompletedPlan();
    fireEvent.click(view.getByRole("button", { name: "Implement" }));

    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain("Model openai:gpt-5.2 is not allowed")
    );
    expect(sends).toBe(1);
  });

  test("shows a failed Continue in Auto send in the card and clears it on retry", async () => {
    startInPlanMode();
    let failNext = true;
    const sendMessageCalls: SendMessageArgs[] = [];
    mockApi = createMockApi({
      sendMessage: (args) => {
        sendMessageCalls.push(args);
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("connection lost"));
        }
        return Promise.resolve({ success: true, data: {} });
      },
    });

    const view = renderToolCall(
      <ProposePlanToolCall
        args={{}}
        workspaceId={WORKSPACE_ID}
        status="completed"
        result={{ success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT }}
        isLatest
      />,
      "auto"
    );
    fireEvent.click(view.getByRole("button", { name: "Continue in Auto" }));
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("connection lost"));

    fireEvent.click(view.getByRole("button", { name: "Continue in Auto" }));
    await waitFor(() => expect(sendMessageCalls).toHaveLength(2));
    await waitFor(() => expect(view.queryByRole("alert") === null).toBe(true));
  });

  describe("latest plan shortcut and palette request (#4963)", () => {
    function pressShortcut(target: Element = document.body) {
      fireEvent.keyDown(target, { key: "Enter", altKey: true });
    }

    function addComposer(value: string): HTMLTextAreaElement {
      const composer = document.createElement("textarea");
      composer.value = value;
      document.body.appendChild(composer);
      composer.focus();
      return composer;
    }

    test("implements from an empty composer, never while typing", async () => {
      startInPlanMode();
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      renderCompletedPlan();
      const composer = addComposer("half-written reply");

      pressShortcut(composer);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendMessageCalls).toHaveLength(0);

      composer.value = "";
      pressShortcut(composer);
      await waitFor(() => expect(sendMessageCalls).toHaveLength(1));
      expect(sendMessageCalls[0]?.message).toBe("Implement the plan");
      expect(sendMessageCalls[0]?.options.agentId).toBe("exec");
      composer.remove();
    });

    test("leaves Alt+Enter to a focused control that already handled it", async () => {
      startInPlanMode();
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      renderCompletedPlan();
      // Like the agent picker, which treats Alt+Enter as Enter and prevents the default.
      const picker = document.createElement("div");
      picker.addEventListener("keydown", (event) => event.preventDefault());
      document.body.appendChild(picker);

      pressShortcut(picker);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendMessageCalls).toHaveLength(0);
      picker.remove();
    });

    test("continues in Auto in Auto mode", async () => {
      startInPlanMode();
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      renderToolCall(
        <ProposePlanToolCall
          args={{}}
          workspaceId={WORKSPACE_ID}
          status="completed"
          result={{ success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT }}
          isLatest
        />,
        "auto"
      );

      pressShortcut();
      await waitFor(() => expect(sendMessageCalls).toHaveLength(1));
      expect(sendMessageCalls[0]?.options.agentId).toBe("auto");
    });

    test("does nothing while the button is disabled (transcript not caught up)", async () => {
      startInPlanMode();
      transcriptCaughtUp = false;
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      renderCompletedPlan();

      pressShortcut();
      const request = createCustomEvent(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, {
        workspaceId: WORKSPACE_ID,
        handled: false,
      });
      window.dispatchEvent(request);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(request.detail.handled).toBe(false);
      expect(sendMessageCalls).toHaveLength(0);
    });

    test("ignores the shortcut when another workspace is selected", async () => {
      startInPlanMode();
      selectedWorkspaceIdForTest = "some-other-workspace";
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      const view = renderCompletedPlan();

      pressShortcut();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendMessageCalls).toHaveLength(0);

      // Control: selecting the plan's workspace makes the same shortcut run.
      selectedWorkspaceIdForTest = WORKSPACE_ID;
      view.rerender(
        wrapToolCall(
          <ProposePlanToolCall
            args={{}}
            workspaceId={WORKSPACE_ID}
            status="completed"
            result={{ success: true, planPath: PLAN_PATH, planContent: PLAN_CONTENT }}
            isLatest
          />
        )
      );
      pressShortcut();
      await waitFor(() => expect(sendMessageCalls).toHaveLength(1));
    });

    test("a palette request for this workspace runs the action and is marked handled", async () => {
      startInPlanMode();
      const sendMessageCalls: SendMessageArgs[] = [];
      mockApi = createMockApi({ sendMessage: recordSendMessage(sendMessageCalls) });
      renderCompletedPlan();

      const otherWorkspace = createCustomEvent(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, {
        workspaceId: "some-other-workspace",
        handled: false,
      });
      window.dispatchEvent(otherWorkspace);
      expect(otherWorkspace.detail.handled).toBe(false);

      const request = createCustomEvent(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, {
        workspaceId: WORKSPACE_ID,
        handled: false,
      });
      window.dispatchEvent(request);
      expect(request.detail.handled).toBe(true);
      await waitFor(() => expect(sendMessageCalls).toHaveLength(1));
      expect(await request.detail.outcome).toBeNull();
    });

    test("a palette request's outcome settles with the action's failure", async () => {
      startInPlanMode();
      mockApi = createMockApi({
        sendMessage: () =>
          Promise.resolve({
            success: false,
            error: { type: "invalid_model_string", message: "Model openai:gpt-5.2 is not allowed" },
          }),
      });
      const view = renderCompletedPlan();

      const request = createCustomEvent(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, {
        workspaceId: WORKSPACE_ID,
        handled: false,
      });
      window.dispatchEvent(request);
      expect(request.detail.handled).toBe(true);
      expect(await request.detail.outcome).toContain("Model openai:gpt-5.2 is not allowed");
      // The card still shows it under itself.
      await waitFor(() =>
        expect(view.getByRole("alert").textContent).toContain("Model openai:gpt-5.2 is not allowed")
      );
    });
  });

  test("renders a plan table of contents derived from the plan's markdown headings", () => {
    // Note: we deliberately don't assert against rendered <h1>/<h2> elements here
    // because some sibling test files mock MarkdownCore at file scope (file-scope
    // module mocks persist across files in this runner). The TOC's source of truth
    // is the markdown TEXT, not the rendered DOM, so this assertion stays robust.
    const planContent = [
      "# Title",
      "",
      "intro paragraph",
      "",
      "## Section A",
      "",
      "body",
      "",
      "## Section B",
      "",
      "more",
    ].join("\n");

    const view = renderCompletedPlan({
      // Own workspace ID: earlier tests leave WORKSPACE_ID's fetched plan in the in-memory
      // latest-plan cache, which takes precedence over the result's embedded content.
      workspaceId: "ws-plan-toc",
      result: { success: true, planPath: PLAN_PATH, planContent },
    });

    const toc = view.getByTestId("plan-toc");
    expect(toc.textContent).toContain("Title");
    expect(toc.textContent).toContain("Section A");
    expect(toc.textContent).toContain("Section B");

    // Each entry is a real <button>, so the user can drive navigation with the
    // keyboard. The dedicated PlanTableOfContents.test.tsx verifies the
    // scrollIntoView wiring directly.
    expect(view.getByRole("button", { name: "Section A" })).toBeDefined();
    expect(view.getByRole("button", { name: "Section B" })).toBeDefined();
  });

  test("does not render a plan TOC for plans with fewer than two visible headings", () => {
    // PLAN_CONTENT only has one heading ("# My Plan"), so the TOC should not appear.
    const view = renderCompletedPlan();
    expect(view.queryByTestId("plan-toc")).toBeNull();
  });

  test("does not render a plan TOC while annotate mode is active", () => {
    // Need at least two h2+ entries; h1 is reserved for the TOC's heading
    // (the plan title) and never shows up as a list item.
    const planContent = "# A\n\nbody\n\n## B\n\nmore\n\n## C\n\nmore";
    const view = renderCompletedPlan({
      workspaceId: "ws-plan-toc-annotate", // See the in-memory cache note above.
      result: { success: true, planPath: PLAN_PATH, planContent },
    });

    // Sanity: TOC is visible before annotate mode.
    expect(view.queryByTestId("plan-toc")).not.toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Annotate" }));

    expect(view.queryByTestId("plan-toc")).toBeNull();
  });
});
