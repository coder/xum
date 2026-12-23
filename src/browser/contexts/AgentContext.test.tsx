import React from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { publishAgentPluginsMutated } from "@/browser/utils/agentPluginMutations";
import { GlobalWindow } from "happy-dom";

import { useWorkspaceStoreRaw as getWorkspaceStoreRaw } from "@/browser/stores/WorkspaceStore";
import { CUSTOM_EVENTS } from "@/common/constants/events";
import { setWorkspaceAgentPick } from "@/browser/utils/aiSelectionIntent";
import type { UserPreferences } from "@/common/config/schemas/userPreferences";
import { getAppConfigStore, getUserPreferences } from "@/browser/stores/AppConfigStore";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { AgentProvider, useAgent, type AgentContextValue } from "./AgentContext";
import { APIProvider, type APIClient } from "./API";
import {
  createConnectionHarness,
  GAP_MODES,
  type ConnectionHarness,
} from "./connection.testHarness";
import { ProjectProvider } from "./ProjectContext";
import { RouterProvider } from "./RouterContext";
import { WorkspaceProvider } from "./WorkspaceContext";
import {
  createTestApiClient,
  createTestConfig,
  createTestPreferencesConfig,
  type TestApiOverrides,
} from "@/browser/testUtils";
import type { AgentAiDefaults } from "@/common/types/agentAiDefaults";
import { getWorkspaceAiSelection } from "@/browser/utils/workspaceAiSettingsSync";

let mockAgentDefinitions: AgentDefinitionDescriptor[] = [];
let mockWorkspaceMetadata = new Map<string, { parentWorkspaceId?: string; agentId?: string }>();
let mockAgentListFails = false;
/** When set, answers `agents.list` instead of the fixed definitions (to order overlapping calls). */
let mockAgentListAnswer: (() => Promise<AgentDefinitionDescriptor[]>) | null = null;

const EXEC_AGENT: AgentDefinitionDescriptor = {
  id: "exec",
  scope: "built-in",
  name: "Exec",
  uiSelectable: true,
  subagentRunnable: false,
};

const PLAN_AGENT: AgentDefinitionDescriptor = {
  id: "plan",
  scope: "built-in",
  name: "Plan",
  uiSelectable: true,
  subagentRunnable: false,
};

const AUTO_PROJECT_AGENT: AgentDefinitionDescriptor = {
  id: "auto",
  scope: "project",
  name: "Auto",
  uiSelectable: true,
  subagentRunnable: false,
};

const REVIEW_PROJECT_AGENT: AgentDefinitionDescriptor = {
  id: "review",
  scope: "project",
  name: "Review",
  uiSelectable: true,
  subagentRunnable: false,
};

const LOCKED_AGENT: AgentDefinitionDescriptor = {
  id: "locked_agent",
  scope: "built-in",
  name: "Locked Agent",
  uiSelectable: false,
  subagentRunnable: false,
};

interface HarnessProps {
  onChange: (value: AgentContextValue) => void;
}

function Harness(props: HarnessProps) {
  const value = useAgent();

  React.useEffect(() => {
    props.onChange(value);
  }, [props, value]);

  return null;
}

function createWorkspaceMetadata(
  workspaceId: string,
  overrides: { parentWorkspaceId?: string; agentId?: string } = {}
): FrontendWorkspaceMetadata {
  return {
    id: workspaceId,
    projectPath: "/tmp/project",
    projectName: "project",
    name: "main",
    namedWorkspacePath: `/tmp/project/${workspaceId}`,
    createdAt: "2025-01-01T00:00:00.000Z",
    runtimeConfig: { type: "local", srcBaseDir: "/tmp/.mux/src" },
    ...overrides,
  };
}

function createEmptyAsyncIterable<T>(): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        next: () => Promise.resolve({ done: true, value: undefined as T }),
      };
    },
  };
}

function createApiClient(
  preferences?: UserPreferences,
  agentAiDefaults?: AgentAiDefaults
): APIClient {
  const workspaceMetadata = Array.from(
    mockWorkspaceMetadata.entries(),
    ([workspaceId, overrides]) => createWorkspaceMetadata(workspaceId, overrides)
  );

  return createTestApiClient({
    config: {
      ...createTestPreferencesConfig(preferences),
      ...(agentAiDefaults != null
        ? {
            getConfig: () =>
              Promise.resolve(
                createTestConfig({ userPreferences: preferences ?? {}, agentAiDefaults })
              ),
          }
        : {}),
    },
    agents: {
      list: () =>
        mockAgentListAnswer?.() ??
        (mockAgentListFails
          ? Promise.reject(new Error("agents unavailable"))
          : Promise.resolve(mockAgentDefinitions)),
    },
    workspace: {
      list: () => Promise.resolve(workspaceMetadata),
      onMetadata: () =>
        Promise.resolve(
          (async function* () {
            yield {
              type: "snapshot" as const,
              workspaces: await Promise.resolve(workspaceMetadata),
            };
          })()
        ),
      onChat: () => Promise.resolve(createEmptyAsyncIterable()),
      getSessionUsage: () => Promise.resolve(undefined),
      getSubagentUsage: () => Promise.resolve({ children: {} }),
      activity: {
        list: () => Promise.resolve({}),
        subscribe: () => Promise.resolve(createEmptyAsyncIterable()),
      },
      truncateHistory: () => Promise.resolve({ success: true as const, data: undefined }),
      interruptStream: () => Promise.resolve({ success: true as const, data: undefined }),
    },
    projects: {
      list: () => Promise.resolve([]),
      listBranches: () => Promise.resolve({ branches: ["main"], recommendedTrunk: "main" }),
      secrets: {
        get: () => Promise.resolve([]),
      },
    },
    server: {
      getLaunchProject: () => Promise.resolve(null),
    },
    terminal: {
      openWindow: () => Promise.resolve(),
    },
  });
}

function renderAgentHarness(props: {
  projectPath: string;
  workspaceId?: string;
  preferences?: UserPreferences;
  agentAiDefaults?: AgentAiDefaults;
  onChange: (value: AgentContextValue) => void;
}) {
  return render(
    <APIProvider client={createApiClient(props.preferences, props.agentAiDefaults)}>
      <RouterProvider>
        <ProjectProvider>
          <WorkspaceProvider>
            <AgentProvider workspaceId={props.workspaceId} projectPath={props.projectPath}>
              <Harness onChange={props.onChange} />
            </AgentProvider>
          </WorkspaceProvider>
        </ProjectProvider>
      </RouterProvider>
    </APIProvider>
  );
}

describe("AgentContext", () => {
  let originalWindow: typeof globalThis.window;
  let originalCustomEvent: typeof globalThis.CustomEvent;
  let originalDocument: typeof globalThis.document;
  let originalLocalStorage: typeof globalThis.localStorage;

  beforeEach(() => {
    mockAgentDefinitions = [];
    mockWorkspaceMetadata = new Map();
    mockAgentListFails = false;
    mockAgentListAnswer = null;

    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    originalLocalStorage = globalThis.localStorage;

    originalCustomEvent = globalThis.CustomEvent;

    const dom = new GlobalWindow();
    globalThis.window = dom as unknown as Window & typeof globalThis;
    globalThis.document = dom.document as unknown as Document;
    globalThis.localStorage = dom.localStorage as unknown as Storage;
    // happy-dom 21 dispatches only its own Event instances; createCustomEvent uses the global.
    globalThis.CustomEvent = dom.CustomEvent as unknown as typeof CustomEvent;
    window.api = {
      platform: "darwin",
      versions: {},
      consumePendingDeepLinks: () => [],
      onDeepLink: () => () => undefined,
    };
  });

  afterEach(() => {
    cleanup();
    getAppConfigStore().updateOptimistically({
      userPreferences: undefined,
      agentAiDefaults: undefined,
    });
    getWorkspaceStoreRaw().dispose();
    mock.restore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.localStorage = originalLocalStorage;
    globalThis.CustomEvent = originalCustomEvent;
  });

  test("project-scoped agent falls back to global default when project preference is unset", async () => {
    const projectPath = "/tmp/project";

    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath,
      preferences: { ai: { globalDefaults: { agentId: "ask" } } },
      onChange: (value) => (contextValue = value),
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("exec");
    });
    expect(getUserPreferences().ai?.projectDefaults).toBeUndefined();
  });

  test("readers outside the agent context resolve a custom agent's inherited defaults", async () => {
    const workspaceId = "ws-custom-agent";
    mockAgentDefinitions = [EXEC_AGENT, { ...REVIEW_PROJECT_AGENT, base: "exec" }];
    mockWorkspaceMetadata = new Map([[workspaceId, { agentId: "review" }]]);

    renderAgentHarness({
      projectPath: "/tmp/project",
      workspaceId,
      agentAiDefaults: { exec: { modelString: "openai:gpt-5.2" } },
      onChange: () => undefined,
    });

    await waitFor(() => {
      expect(getWorkspaceAiSelection(workspaceId, "review").model).toBe("openai:gpt-5.2");
    });
  });

  test("a plugin mutation reloads the agent list (#6629)", async () => {
    mockAgentDefinitions = [EXEC_AGENT];
    let contextValue: AgentContextValue | undefined;
    renderAgentHarness({
      projectPath: "/tmp/project",
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["exec"]));

    // A component review approved a plugin agent: the picker must show it without a remount.
    mockAgentDefinitions = [EXEC_AGENT, REVIEW_PROJECT_AGENT];
    act(() => publishAgentPluginsMutated());
    await waitFor(() =>
      expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["exec", "review"])
    );
  });

  test("an older agent list answer does not replace a newer one (#6629)", async () => {
    const answers: Array<(agents: AgentDefinitionDescriptor[]) => void> = [];
    mockAgentListAnswer = () => new Promise((resolve) => answers.push(resolve));
    let contextValue: AgentContextValue | undefined;
    renderAgentHarness({
      projectPath: "/tmp/project",
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => expect(answers).toHaveLength(1));

    // A component review approves a plugin agent while the initial load is still pending.
    act(() => publishAgentPluginsMutated());
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]([EXEC_AGENT, REVIEW_PROJECT_AGENT]);
    await waitFor(() =>
      expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["exec", "review"])
    );
    // The older answer arrives last; flush its continuation before checking.
    answers[0]([EXEC_AGENT]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["exec", "review"]);
  });

  test("a failed agent refresh drops the inherited defaults it loaded before", async () => {
    const workspaceId = "ws-custom-agent";
    mockAgentDefinitions = [EXEC_AGENT, { ...REVIEW_PROJECT_AGENT, base: "exec" }];
    mockWorkspaceMetadata = new Map([[workspaceId, { agentId: "review" }]]);
    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath: "/tmp/project",
      workspaceId,
      agentAiDefaults: { exec: { modelString: "openai:gpt-5.2" } },
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => {
      expect(getWorkspaceAiSelection(workspaceId, "review").model).toBe("openai:gpt-5.2");
    });

    mockAgentListFails = true;
    await act(async () => {
      await contextValue?.refresh();
    });

    expect(contextValue?.loadFailed).toBe(true);
    expect(getWorkspaceAiSelection(workspaceId, "review").model).not.toBe("openai:gpt-5.2");
  });

  test("project-scoped preference takes precedence over global default", async () => {
    const projectPath = "/tmp/project";

    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath,
      preferences: {
        ai: {
          globalDefaults: { agentId: "ask" },
          projectDefaults: { [projectPath]: { agentId: "plan" } },
        },
      },
      onChange: (value) => (contextValue = value),
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("plan");
    });
  });

  test("a workspace without a saved agent follows project default agent changes", async () => {
    const workspaceId = "ws-project-default-agent";
    mockAgentDefinitions = [EXEC_AGENT, PLAN_AGENT, REVIEW_PROJECT_AGENT];
    mockWorkspaceMetadata = new Map([[workspaceId, {}]]);
    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath: "/tmp/project",
      workspaceId,
      preferences: { ai: { projectDefaults: { "/tmp/project": { agentId: "plan" } } } },
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => {
      expect(contextValue?.agentId).toBe("plan");
    });

    act(() => {
      getAppConfigStore().updateOptimistically({
        userPreferences: { ai: { projectDefaults: { "/tmp/project": { agentId: "review" } } } },
      });
    });
    await waitFor(() => {
      expect(contextValue?.agentId).toBe("review");
    });
  });

  test("cycle shortcut advances to next agent", async () => {
    const projectPath = "/tmp/project";
    mockAgentDefinitions = [EXEC_AGENT, PLAN_AGENT];

    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath,
      preferences: { ai: { globalDefaults: { agentId: "exec" } } },
      onChange: (value) => (contextValue = value),
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("exec");
      expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["exec", "plan"]);
    });

    window.api = { platform: "darwin", versions: {} };

    fireEvent.keyDown(window, {
      key: ".",
      code: "Period",
      metaKey: true,
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("plan");
    });
  });

  test("cycle shortcut skips an agent a bash-only chat cannot run", async () => {
    mockAgentDefinitions = [
      EXEC_AGENT,
      { ...PLAN_AGENT, bashOnlyRefusal: "Bash-only mode has no plan mode." },
      REVIEW_PROJECT_AGENT,
    ];
    let contextValue: AgentContextValue | undefined;
    renderAgentHarness({
      projectPath: "/tmp/project",
      preferences: { ai: { globalDefaults: { agentId: "exec" } } },
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => expect(contextValue?.agents).toHaveLength(3));
    window.api = { platform: "darwin", versions: {} };

    fireEvent.keyDown(window, { key: ".", code: "Period", metaKey: true });

    await waitFor(() => expect(contextValue?.agentId).toBe("review"));
  });

  test("turning bash-only on or off reloads the agent list", async () => {
    mockAgentDefinitions = [EXEC_AGENT, PLAN_AGENT];
    let contextValue: AgentContextValue | undefined;
    renderAgentHarness({
      projectPath: "/tmp/project",
      onChange: (value) => (contextValue = value),
    });
    await waitFor(() => expect(contextValue?.agents).toHaveLength(2));

    const refused = { ...PLAN_AGENT, bashOnlyRefusal: "Bash-only mode has no plan mode." };
    mockAgentDefinitions = [EXEC_AGENT, refused];
    act(() => getAppConfigStore().updateOptimistically({ experiments: { "bash-only": true } }));
    await waitFor(() => expect(contextValue?.agents).toEqual([EXEC_AGENT, refused]));

    mockAgentDefinitions = [EXEC_AGENT, PLAN_AGENT];
    act(() => getAppConfigStore().updateOptimistically({ experiments: { "bash-only": false } }));
    await waitFor(() => expect(contextValue?.agents).toEqual([EXEC_AGENT, PLAN_AGENT]));
  });

  test("cycle shortcut advances away from a custom auto agent", async () => {
    const projectPath = "/tmp/project";
    mockAgentDefinitions = [AUTO_PROJECT_AGENT, REVIEW_PROJECT_AGENT];

    let contextValue: AgentContextValue | undefined;

    renderAgentHarness({
      projectPath,
      preferences: { ai: { globalDefaults: { agentId: "auto" } } },
      onChange: (value) => (contextValue = value),
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("auto");
      expect(contextValue?.agents.map((agent) => agent.id)).toEqual(["auto", "review"]);
    });

    window.api = { platform: "darwin", versions: {} };

    fireEvent.keyDown(window, {
      key: ".",
      code: "Period",
      metaKey: true,
    });

    await waitFor(() => {
      expect(contextValue?.agentId).toBe("review");
    });
  });

  test("shortcut actions do not override a locked workspace agent", async () => {
    const projectPath = "/tmp/project";
    const lockedWorkspaceId = "locked-workspace";
    mockAgentDefinitions = [EXEC_AGENT, PLAN_AGENT];
    mockWorkspaceMetadata.set(lockedWorkspaceId, {
      parentWorkspaceId: "parent-workspace",
      agentId: "exec",
    });
    setWorkspaceAgentPick(lockedWorkspaceId, "plan");

    let contextValue: AgentContextValue | undefined;
    let openPickerEvents = 0;
    const handleOpenPicker = () => {
      openPickerEvents += 1;
    };
    window.addEventListener(CUSTOM_EVENTS.OPEN_AGENT_PICKER, handleOpenPicker as EventListener);

    try {
      renderAgentHarness({
        workspaceId: lockedWorkspaceId,
        projectPath,
        onChange: (value) => (contextValue = value),
      });

      await waitFor(() => {
        // Backend-assigned agent overrides a stale agent pick in locked workspaces.
        expect(contextValue?.agentId).toBe("exec");
      });

      window.api = { platform: "darwin", versions: {} };

      // Open picker shortcut should no-op for locked workspaces.
      fireEvent.keyDown(window, {
        key: "A",
        ctrlKey: true,
        metaKey: true,
        shiftKey: true,
      });

      // Cycle and secondary shortcut actions should no-op as well.
      fireEvent.keyDown(window, {
        key: ".",
        code: "Period",
        metaKey: true,
      });
      fireEvent.keyDown(window, {
        key: ">",
        code: "Period",
        metaKey: true,
        shiftKey: true,
      });

      await waitFor(() => {
        expect(contextValue?.agentId).toBe("exec");
      });
      expect(openPickerEvents).toBe(0);
    } finally {
      window.removeEventListener(
        CUSTOM_EVENTS.OPEN_AGENT_PICKER,
        handleOpenPicker as EventListener
      );
    }
  });

  test("removed non-selectable agent in mutable workspace remaps and does not block shortcut actions", async () => {
    const projectPath = "/tmp/project";
    mockAgentDefinitions = [LOCKED_AGENT, EXEC_AGENT, PLAN_AGENT];

    let contextValue: AgentContextValue | undefined;
    let openPickerEvents = 0;
    const handleOpenPicker = () => {
      openPickerEvents += 1;
    };
    window.addEventListener(CUSTOM_EVENTS.OPEN_AGENT_PICKER, handleOpenPicker as EventListener);

    try {
      renderAgentHarness({
        projectPath,
        preferences: { ai: { projectDefaults: { [projectPath]: { agentId: "mux" } } } },
        onChange: (value) => (contextValue = value),
      });

      await waitFor(() => {
        expect(contextValue?.agentId).toBe("exec");
      });
      // The removed agent resolves at read time; no repair write reaches config.json.
      expect(getUserPreferences().ai?.projectDefaults?.[projectPath]?.agentId).toBe("mux");

      window.api = { platform: "darwin", versions: {} };

      fireEvent.keyDown(window, {
        key: "A",
        ctrlKey: true,
        metaKey: true,
        shiftKey: true,
      });

      fireEvent.keyDown(window, {
        key: ".",
        code: "Period",
        metaKey: true,
      });

      await waitFor(() => {
        expect(contextValue?.agentId).toBe("plan");
      });
      expect(openPickerEvents).toBe(1);
    } finally {
      window.removeEventListener(
        CUSTOM_EVENTS.OPEN_AGENT_PICKER,
        handleOpenPicker as EventListener
      );
    }
  });
});

// A reconnect brings a new client, so the agents load again. The picker keeps the agents it shows
// until that reload answers; only another workspace or project clears them.
describe.each([...GAP_MODES])("AgentContext across a reconnect (%s)", (mode) => {
  let originalWindow: typeof globalThis.window;
  let originalDocument: typeof globalThis.document;
  let harness: ConnectionHarness;
  /** The agents the next server lists, or a promise that answers later. */
  let serverAgents: AgentDefinitionDescriptor[] | Promise<AgentDefinitionDescriptor[]>;
  let latest: AgentContextValue | undefined;

  beforeEach(() => {
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    const dom = new GlobalWindow();
    globalThis.window = dom as unknown as Window & typeof globalThis;
    globalThis.document = dom.document as unknown as Document;
    latest = undefined;
    serverAgents = [EXEC_AGENT];
    harness = createConnectionHarness(mode, (): TestApiOverrides<APIClient> => {
      const answer = serverAgents;
      return { agents: { list: () => Promise.resolve(answer) } };
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });

  function renderAgents(workspaceId: string) {
    const tree = (id: string) => (
      <harness.Wrapper>
        <AgentProvider workspaceId={id} projectPath="/tmp/project">
          <Harness onChange={(value) => (latest = value)} />
        </AgentProvider>
      </harness.Wrapper>
    );
    const view = render(tree(workspaceId));
    return { rerender: (id: string) => view.rerender(tree(id)) };
  }

  test("keeps the shown agents until the reload answers", async () => {
    renderAgents("ws-a");
    await waitFor(() => expect(latest?.agents.map((agent) => agent.id)).toEqual(["exec"]));

    let answer: ((agents: AgentDefinitionDescriptor[]) => void) | null = null;
    serverAgents = new Promise((resolve) => (answer = resolve));
    await harness.drop();
    harness.reconnect();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(latest?.loaded).toBe(true);
    expect(latest?.loadFailed).toBe(false);
    expect(latest?.agents.map((agent) => agent.id)).toEqual(["exec"]);

    act(() => answer?.([EXEC_AGENT, PLAN_AGENT]));
    await waitFor(() => expect(latest?.agents.map((agent) => agent.id)).toEqual(["exec", "plan"]));
  });

  test("a workspace switch while offline clears the shown agents", async () => {
    const view = renderAgents("ws-a");
    await waitFor(() => expect(latest?.agents.map((agent) => agent.id)).toEqual(["exec"]));

    await harness.drop();
    view.rerender("ws-b");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(latest?.agents).toEqual([]);

    serverAgents = [PLAN_AGENT];
    harness.reconnect();
    await waitFor(() => expect(latest?.agents.map((agent) => agent.id)).toEqual(["plan"]));
  });
});
