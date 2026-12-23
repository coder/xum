import { describe, expect, test, mock, spyOn } from "bun:test";
import { buildCoreSources } from "./sources";
import { removeWorkspaceConfirmOptions } from "./removeWorkspaceConfirm";
import type { ConfirmDialogOptions } from "@/browser/contexts/ConfirmDialogContext";
import { workspaceStore } from "@/browser/stores/WorkspaceStore";
import { TRANSCRIPT_NOT_CAUGHT_UP_MESSAGE } from "@/constants/transcriptBarrier";
import type { ProjectConfig } from "@/node/config";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { GlobalWindow } from "happy-dom";
import {
  markAiSelectionIntent,
  resetAiSelectionIntentForTests,
} from "@/browser/utils/aiSelectionIntent";
import { getAppConfigStore, getUserPreferences } from "@/browser/stores/AppConfigStore";
import { normalizeUserPreferences } from "@/common/config/schemas/userPreferences";
import { applyMergePatch } from "@/common/utils/applyMergePatch";
import { CUSTOM_EVENTS } from "@/common/constants/events";
import type { WorkspaceState } from "@/browser/stores/WorkspaceStore";
import type { APIClient } from "@/browser/contexts/API";
import { createTestApiClient, createTestConfig, type TestApiOverrides } from "@/browser/testUtils";
import type { UpdateChannel } from "@/common/types/project";
import {
  consumePendingPluginsSectionIntent,
  subscribePluginsSectionIntents,
  type PluginsSectionIntent,
} from "@/browser/features/Settings/Sections/pluginsSectionIntents";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import { MCP_APP_ENTRYPOINT_NOT_CONNECTED } from "@/browser/features/RightSidebar/AppViewTab/openMcpAppEntrypoint";
import { CommandIds } from "@/browser/utils/commandIds";
import { QuotaLimitedStorage } from "../../../../tests/ui/quotaLimitedStorage";
import { updateRightSidebarLayout } from "@/browser/utils/rightSidebarTabFocus";
import { withAppViewTab } from "@/browser/features/RightSidebar/AppViewTab/appViewTabs";
import type { OpenLocalServerResult, RemoteConnectionApi } from "@/common/types/remoteConnection";

import { readPersistedState, updatePersistedState } from "@/browser/hooks/usePersistedState";
import { getRightSidebarCollapsedKey, getRightSidebarLayoutKey } from "@/common/constants/storage";
import { focusInstructionsTab } from "@/browser/utils/instructionsTabFocus";
import { readRightSidebarLayout } from "@/browser/utils/rightSidebarTabFocus";
import {
  getDefaultRightSidebarLayoutState,
  getFocusedActiveTab,
  selectOrAddTab,
} from "@/browser/utils/rightSidebarLayout";

const mk = (over: Partial<Parameters<typeof buildCoreSources>[0]> = {}) => {
  const userProjects = new Map<string, ProjectConfig>();
  userProjects.set("/repo/a", {
    workspaces: [{ path: "/repo/a/feat-x" }, { path: "/repo/a/feat-y" }],
  });
  const workspaceMetadata = new Map<string, FrontendWorkspaceMetadata>();
  workspaceMetadata.set("w1", {
    id: "w1",
    name: "feat-x",
    projectName: "a",
    projectPath: "/repo/a",
    namedWorkspacePath: "/repo/a/feat-x",
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
  });
  workspaceMetadata.set("w2", {
    id: "w2",
    name: "feat-y",
    projectName: "a",
    projectPath: "/repo/a",
    namedWorkspacePath: "/repo/a/feat-y",
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
  });
  const params: Parameters<typeof buildCoreSources>[0] = {
    userProjects,
    themePreference: "dark",
    supportedUpdateChannels: ["stable", "nightly"],
    workspaceMetadata,
    selectedWorkspace: {
      projectPath: "/repo/a",
      projectName: "a",
      namedWorkspacePath: "/repo/a/feat-x",
      workspaceId: "w1",
    },
    confirmDialog: () => Promise.resolve(true),
    streamingModels: new Map<string, string>(),
    getThinkingLevel: () => "off",
    onSetThinkingLevel: () => undefined,
    getReasoningMode: () => "standard",
    onToggleReasoningMode: () => undefined,
    getFastMode: () => false,
    onToggleFastMode: () => undefined,
    getUltrafastMode: () => false,
    onToggleUltrafastMode: () => undefined,
    getEffectiveComposerModel: () => "anthropic:claude-sonnet-4-5",
    onStartWorkspaceCreation: () => undefined,
    onStartScratchCreation: () => undefined,
    onStartMultiProjectWorkspaceCreation: () => undefined,
    multiProjectWorkspacesEnabled: true,
    onArchiveMergedWorkspacesInProject: () => Promise.resolve(),
    onSelectWorkspace: () => undefined,
    onRemoveWorkspace: () => Promise.resolve({ success: true }),
    onRemoveSubagent: () => Promise.resolve(),
    onUpdateTitle: () => Promise.resolve({ success: true }),
    onAddProject: () => undefined,
    onRemoveProject: () => undefined,
    onToggleSidebar: () => undefined,
    onNavigateWorkspace: () => undefined,
    onMovePinnedChat: () => undefined,
    onOpenWorkspaceInTerminal: () => undefined,
    onToggleTheme: () => undefined,
    onSetTheme: () => undefined,
    api: createTestApiClient({
      workspace: {
        resetContext: () => Promise.resolve({ success: true, data: "reset" }),
        truncateHistory: () => Promise.resolve({ success: true, data: undefined }),
        interruptStream: () => Promise.resolve({ success: true, data: undefined }),
      },
      analytics: {
        rebuildDatabase: () => Promise.resolve({ success: true, workspacesIngested: 2 }),
      },
    }),
    getBranchesForProject: () =>
      Promise.resolve({
        branches: ["main"],
        recommendedTrunk: "main",
      }),
    ...over,
  };
  return buildCoreSources(params);
};

interface ToastEventDetail {
  type: "success" | "error";
  message: string;
  title?: string;
}

const getActions = (over: Partial<Parameters<typeof buildCoreSources>[0]> = {}) =>
  mk(over).flatMap((source) => source());

describe("workspace selectors exclude ephemeral side chats", () => {
  const root: FrontendWorkspaceMetadata = {
    id: "root",
    name: "root",
    projectName: "project",
    projectPath: "/repo",
    namedWorkspacePath: "/repo/root",
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
  };
  const side: FrontendWorkspaceMetadata = {
    ...root,
    id: "side",
    name: "side",
    sideChatParentWorkspaceId: root.id,
  };

  test("switch, terminal, title and removal lists use the same filtered membership", async () => {
    const workspaceMetadata = new Map([
      [root.id, root],
      [side.id, side],
    ]);
    const actions = getActions({ workspaceMetadata });
    expect(actions.some((action) => action.id === CommandIds.workspaceSwitch(root.id))).toBe(true);
    expect(actions.some((action) => action.id === CommandIds.workspaceSwitch(side.id))).toBe(false);
    for (const id of [
      CommandIds.workspaceOpenTerminal(),
      CommandIds.workspaceEditTitleAny(),
      CommandIds.workspaceRemoveAny(),
    ]) {
      const action = actions.find((candidate) => candidate.id === id);
      const field = action?.prompt?.fields[0];
      if (field?.type !== "select") throw new Error("expected workspace selector");
      expect((await field.getOptions({})).map((option) => option.id)).toEqual([root.id]);
    }
    // It is still useful to rename the current side chat, but not to remove/open a workspace
    // terminal for it (the tab's own Close action owns discarding the ephemeral conversation).
    const current = getActions({
      workspaceMetadata,
      selectedWorkspace: {
        workspaceId: side.id,
        projectPath: side.projectPath,
        projectName: side.projectName,
        namedWorkspacePath: side.namedWorkspacePath,
      },
    });
    expect(current.some((action) => action.id === CommandIds.workspaceEditTitle())).toBe(true);
    expect(current.some((action) => action.id === CommandIds.workspaceOpenTerminalCurrent())).toBe(
      false
    );
    expect(current.some((action) => action.id === CommandIds.workspaceRemove())).toBe(false);
  });
});

describe("Auto routing palette actions", () => {
  const ids = [
    CommandIds.toggleAutoRouting("model"),
    CommandIds.toggleAutoRouting("thinkingLevel"),
  ];

  test("appear only while the experiment is on, for the workspace and the creation composer", () => {
    const wired = {
      getAutoRouting: () => false,
      onSetAutoRouting: () => undefined,
    };
    const off = getActions({ ...wired, autoModelRoutingEnabled: false }).map((a) => a.id);
    expect(off).not.toContain(ids[0]);
    expect(off).not.toContain(ids[1]);

    const on = getActions({ ...wired, autoModelRoutingEnabled: true }).map((a) => a.id);
    expect(on).toContain(ids[0]);
    expect(on).toContain(ids[1]);

    const creation = getActions({
      ...wired,
      autoModelRoutingEnabled: true,
      selectedWorkspace: null,
      creationScopeId: "project:/repo/b",
    }).map((a) => a.id);
    expect(creation).toContain(ids[0]);
    expect(creation).toContain(ids[1]);
  });

  test("each action flips its own dimension for the composer's scope", () => {
    const onSetAutoRouting = mock(
      (_scopeId: string, _dimension: "model" | "thinkingLevel", _active: boolean) => undefined
    );
    const actions = getActions({
      autoModelRoutingEnabled: true,
      getAutoRouting: (_scopeId, dimension) => dimension === "model",
      onSetAutoRouting,
    });
    void actions.find((a) => a.id === ids[0])?.run();
    void actions.find((a) => a.id === ids[1])?.run();
    expect(onSetAutoRouting.mock.calls).toEqual([
      ["w1", "model", false],
      ["w1", "thinkingLevel", true],
    ]);
  });
});

const workspaceApi = (workspace: TestApiOverrides<APIClient["workspace"]>) =>
  createTestApiClient({
    workspace: {
      resetContext: () => Promise.resolve({ success: true as const, data: "reset" as const }),
      truncateHistory: () => Promise.resolve({ success: true as const, data: undefined }),
      interruptStream: () => Promise.resolve({ success: true as const, data: undefined }),
      ...workspace,
    },
  });

const getResetContextAction = (over: Partial<Parameters<typeof buildCoreSources>[0]> = {}) => {
  const action = getActions(over).find(
    (candidate) => candidate.title === "Reset Context, Preserve History"
  );
  if (!action) {
    throw new Error("Expected reset context action");
  }
  return action;
};

const collectCommandEvents = () => {
  const receivedToasts: ToastEventDetail[] = [];
  const clearEvents: string[] = [];
  const handleToast = (event: Event) => {
    receivedToasts.push((event as CustomEvent<ToastEventDetail>).detail);
  };
  const handleComposerClear = (event: Event) => {
    clearEvents.push((event as CustomEvent<{ workspaceId: string }>).detail.workspaceId);
  };

  window.addEventListener(CUSTOM_EVENTS.ANALYTICS_REBUILD_TOAST, handleToast);
  window.addEventListener(CUSTOM_EVENTS.CLEAR_CHAT_COMPOSER, handleComposerClear);

  return {
    receivedToasts,
    clearEvents,
    dispose: () => {
      window.removeEventListener(CUSTOM_EVENTS.CLEAR_CHAT_COMPOSER, handleComposerClear);
      window.removeEventListener(CUSTOM_EVENTS.ANALYTICS_REBUILD_TOAST, handleToast);
    },
  };
};

async function withTestWindow<T>(
  fn: () => Promise<T> | T,
  options: { transcriptCaughtUp?: boolean } = {}
): Promise<T> {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;
  // History-mutating chat actions read the transcript barrier from the singleton store at
  // dispatch time; pin it instead of replaying an onChat subscription for the palette tests.
  const barrierSpy = spyOn(workspaceStore, "isWorkspaceTranscriptCaughtUp").mockReturnValue(
    options.transcriptCaughtUp ?? true
  );

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;
  document.body
    .appendChild(document.createElement("div"))
    .setAttribute("data-component", "ChatInputSection");

  try {
    return await fn();
  } finally {
    barrierSpy.mockRestore();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
}

test("chat commands include separate reset context and clear history actions", async () => {
  await withTestWindow(async () => {
    const resetContext = mock(() =>
      Promise.resolve({ success: true as const, data: "reset" as const })
    );
    const truncateHistory = mock(() =>
      Promise.resolve({ success: true as const, data: undefined })
    );
    const actions = getActions({
      api: workspaceApi({ resetContext, truncateHistory }),
    });

    const resetAction = actions.find(
      (action) => action.title === "Reset Context, Preserve History"
    );
    const clearAction = actions.find((action) => action.title === "Clear History");

    if (!resetAction) {
      throw new Error("Expected reset context action");
    }
    expect(resetAction.keywords).toEqual([
      "context reset",
      "soft clear",
      "preserve history",
      "reset chat",
    ]);
    if (!clearAction) {
      throw new Error("Expected clear history action");
    }

    await Promise.resolve(resetAction.run());
    expect(resetContext).toHaveBeenCalledWith({ workspaceId: "w1" });
    expect(truncateHistory).not.toHaveBeenCalled();

    await Promise.resolve(clearAction.run());
    expect(truncateHistory).toHaveBeenCalledWith({ workspaceId: "w1", percentage: 1.0 });
  });
});

test("reset context and history truncation refuse while the transcript is not caught up", async () => {
  await withTestWindow(
    async () => {
      const resetContext = mock(() =>
        Promise.resolve({ success: true as const, data: "reset" as const })
      );
      const truncateHistory = mock(() =>
        Promise.resolve({ success: true as const, data: undefined })
      );
      const actions = getActions({ api: workspaceApi({ resetContext, truncateHistory }) });
      const guarded = actions.filter(
        (action) =>
          action.title === "Reset Context, Preserve History" ||
          action.title === "Clear History" ||
          action.title.startsWith("Truncate History to ")
      );
      expect(guarded.length).toBe(5);

      for (const action of guarded) {
        const events = collectCommandEvents();
        try {
          let thrown: unknown;
          try {
            await Promise.resolve(action.run());
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(Error);
          expect(thrown instanceof Error ? thrown.message : undefined).toBe(
            TRANSCRIPT_NOT_CAUGHT_UP_MESSAGE
          );
          expect(events.receivedToasts).toEqual([
            { type: "error", message: TRANSCRIPT_NOT_CAUGHT_UP_MESSAGE },
          ]);
          expect(events.clearEvents).toEqual([]);
        } finally {
          events.dispose();
        }
      }
      expect(resetContext).not.toHaveBeenCalled();
      expect(truncateHistory).not.toHaveBeenCalled();
    },
    { transcriptCaughtUp: false }
  );
});

// #6627: the palette runs actions without a catch, so a lost connection must still show an
// error instead of closing the palette with no word on the sign-out.
test("plugin sign-out command reports a transport failure", async () => {
  await withTestWindow(async () => {
    const api = createMockORPCClient({});
    api.agentPlugins.pendingSignOuts = () =>
      Promise.resolve({ kind: "pending", servers: ["https://x/mcp"] });
    api.agentPlugins.signOutPluginServers = () => Promise.reject(new Error("connection lost"));
    const events = collectCommandEvents();
    try {
      const action = getActions({ api, onOpenSettings: mock() }).find(
        (a) => a.id === CommandIds.pluginsSignOutServers()
      );
      await action!.run();
      expect(events.receivedToasts).toEqual([{ type: "error", message: "connection lost" }]);
    } finally {
      events.dispose();
    }
  });
});

describe("plugin update commands", () => {
  const sha = (char: string) => char.repeat(40);
  const check = (name: string) => ({
    name,
    status: "update-available" as const,
    remoteSha: sha("b"),
  });
  const preview = (name: string, changes: Array<{ summary: string }>) => ({
    success: true as const,
    data: { name, fromSha: sha("a"), toSha: sha("b"), changes, warnings: [] },
  });

  const pluginApi = (
    checks: Array<ReturnType<typeof check>>,
    previews: Record<string, ReturnType<typeof preview>>
  ) => {
    const api = createMockORPCClient({ agentPlugins: { updateChecks: checks } });
    api.agentPlugins.previewUpdate = ((input: { name: string }) =>
      Promise.resolve(previews[input.name])) as unknown as typeof api.agentPlugins.previewUpdate;
    const updated: string[] = [];
    api.agentPlugins.update = ((input: { name: string }) => {
      updated.push(input.name);
      return Promise.resolve({ success: true });
    }) as unknown as typeof api.agentPlugins.update;
    return { api, updated };
  };

  const runCommand = async (
    id: string,
    api: ReturnType<typeof pluginApi>["api"]
  ): Promise<{
    intents: PluginsSectionIntent[];
    toasts: ReturnType<typeof collectCommandEvents>["receivedToasts"];
    openSettings: ReturnType<typeof mock>;
  }> => {
    const openSettings = mock(() => undefined);
    const intents: PluginsSectionIntent[] = [];
    const unsubscribe = subscribePluginsSectionIntents((intent) => intents.push(intent));
    const events = collectCommandEvents();
    try {
      const action = getActions({ api, onOpenSettings: openSettings }).find((a) => a.id === id);
      await action!.run();
      return { intents, toasts: events.receivedToasts, openSettings };
    } finally {
      events.dispose();
      unsubscribe();
    }
  };

  test("Update All Plugins applies neutral updates and opens the capability-changing review in the section", async () => {
    await withTestWindow(async () => {
      const review = preview("beta", [{ summary: "adds skill 'review'" }]);
      const { api, updated } = pluginApi([check("alpha"), check("beta")], {
        alpha: preview("alpha", []),
        beta: review,
      });
      const { intents, toasts, openSettings } = await runCommand(
        CommandIds.pluginsUpdateAll(),
        api
      );

      expect(updated).toEqual(["alpha"]);
      expect(intents).toContainEqual({ type: "review-updates", reviews: [review.data] });
      expect(openSettings).toHaveBeenCalledWith("plugins");
      // A review waiting on the user is not a failure.
      expect(toasts.map((toast) => toast.type)).toEqual(["success"]);
    });
  });

  test("Update All Plugins keeps the reviews for a Settings that is not open yet", async () => {
    await withTestWindow(async () => {
      const review = preview("beta", [{ summary: "adds skill 'review'" }]);
      const { api } = pluginApi([check("alpha"), check("beta")], {
        alpha: preview("alpha", []),
        beta: review,
      });
      consumePendingPluginsSectionIntent();
      const action = getActions({ api, onOpenSettings: mock(() => undefined) }).find(
        (a) => a.id === CommandIds.pluginsUpdateAll()
      );

      await action!.run();

      // With no section mounted only the latest intent survives: it must be the reviews.
      expect(consumePendingPluginsSectionIntent()).toEqual({
        type: "review-updates",
        reviews: [review.data],
      });
    });
  });

  test("Update All Plugins reports a transport failure", async () => {
    await withTestWindow(async () => {
      const { api } = pluginApi([], {});
      api.agentPlugins.checkUpdates = () => Promise.reject(new Error("connection lost"));
      const { toasts, openSettings } = await runCommand(CommandIds.pluginsUpdateAll(), api);

      expect(toasts).toEqual([{ type: "error", message: "connection lost" }]);
      expect(openSettings).not.toHaveBeenCalled();
    });
  });

  test("Update All Plugins with nothing pending stays out of Settings", async () => {
    await withTestWindow(async () => {
      const { api, updated } = pluginApi([], {});
      const { intents, toasts, openSettings } = await runCommand(
        CommandIds.pluginsUpdateAll(),
        api
      );

      expect(updated).toEqual([]);
      expect(intents.map((intent) => intent.type)).toEqual(["refresh"]);
      expect(toasts.map((toast) => toast.type)).toEqual(["success"]);
      expect(openSettings).not.toHaveBeenCalled();
    });
  });

  test("Update Agent Plugin opens the section review of a capability-changing update", async () => {
    await withTestWindow(async () => {
      const review = preview("beta", [{ summary: "adds skill 'review'" }]);
      const { api, updated } = pluginApi([check("beta")], { beta: review });
      const openSettings = mock(() => undefined);
      const intents: PluginsSectionIntent[] = [];
      const unsubscribe = subscribePluginsSectionIntents((intent) => intents.push(intent));
      try {
        const action = getActions({ api, onOpenSettings: openSettings }).find(
          (a) => a.id === CommandIds.pluginsUpdateOne()
        );
        await action!.prompt!.onSubmit({ pluginName: "beta" });

        expect(updated).toEqual([]);
        expect(intents).toEqual([{ type: "review-updates", reviews: [review.data] }]);
        expect(openSettings).toHaveBeenCalledWith("plugins");
      } finally {
        unsubscribe();
      }
    });
  });
});

test("reset context command dispatches composer and toast outcomes", async () => {
  await withTestWindow(async () => {
    const cases = [
      {
        result: { success: true as const, data: "reset" as const },
        clearEvents: ["w1"],
        receivedToasts: [{ type: "success" as const, message: "Context reset; history preserved" }],
      },
      {
        result: { success: true as const, data: "noop" as const },
        clearEvents: [],
        receivedToasts: [{ type: "success" as const, message: "No context to reset" }],
      },
      {
        result: { success: false as const, error: "reset failed" },
        clearEvents: [],
        receivedToasts: [{ type: "error" as const, message: "reset failed" }],
        errorMessage: "reset failed",
      },
    ];

    for (const testCase of cases) {
      const resetContext = mock(() => Promise.resolve(testCase.result));
      const events = collectCommandEvents();
      try {
        const resetAction = getResetContextAction({
          api: workspaceApi({ resetContext }),
        });

        let thrown: unknown;
        try {
          await Promise.resolve(resetAction.run());
        } catch (error) {
          thrown = error;
        }

        if (testCase.errorMessage) {
          expect(thrown).toBeInstanceOf(Error);
          expect(thrown instanceof Error ? thrown.message : undefined).toBe(testCase.errorMessage);
        } else {
          expect(thrown).toBeUndefined();
        }
        expect(events.clearEvents).toEqual(testCase.clearEvents);
        expect(events.receivedToasts).toEqual(testCase.receivedToasts);
      } finally {
        events.dispose();
      }
    }
  });
});

test("buildCoreSources includes create/switch workspace actions", () => {
  const actions = getActions();
  const titles = actions.map((a) => a.title);
  expect(titles.some((t) => t.startsWith("Create New Workspace"))).toBe(true);
  // Workspace switcher shows workspace name (or title) as primary label
  expect(titles.some((t) => t.includes("feat-x") || t.includes("feat-y"))).toBe(true);
  expect(titles.includes("Right Sidebar: Split Horizontally")).toBe(true);
  expect(titles.includes("Right Sidebar: Split Vertically")).toBe(true);
  expect(titles.includes("Right Sidebar: Add Tool…")).toBe(true);
  expect(titles.includes("Right Sidebar: Focus Terminal")).toBe(true);
  expect(titles.includes("New Terminal Window")).toBe(true);
  expect(titles.includes("Open Terminal Window for Workspace…")).toBe(true);
});

// #6856: on a Windows server, paths use "\\". The titles name the last segment, not the path.
test("project and workspace commands name Windows server paths by their last segment", async () => {
  const projectPath = "C:\\Users\\u\\repo";
  const namedWorkspacePath = "C:\\Users\\u\\.xum\\src\\repo\\feat-x";
  const userProjects = new Map<string, ProjectConfig>([
    [projectPath, { workspaces: [{ path: namedWorkspacePath }] }],
  ]);
  const confirmTitles: string[] = [];
  const actions = getActions({
    userProjects,
    selectedWorkspace: { projectPath, projectName: "repo", namedWorkspacePath, workspaceId: "w1" },
    confirmDialog: (options: ConfirmDialogOptions) => {
      confirmTitles.push(options.title);
      return Promise.resolve(false);
    },
  });
  expect(actions.find((a) => a.id === CommandIds.projectRemove(projectPath))?.title).toBe(
    "Remove Project repo…"
  );
  expect(actions.find((a) => a.id === CommandIds.workspaceRemove())?.subtitle).toBe("repo/feat-x");
  await actions
    .find((a) => a.id === CommandIds.workspaceArchiveMergedInProject())
    ?.prompt?.onSubmit({ projectPath });
  expect(confirmTitles).toEqual(["Archive merged workspaces in repo?"]);
});

test("appearance commands offer auto when a manual theme is selected", () => {
  const actions = getActions({ themePreference: "dark" });

  const autoAction = actions.find((action) => action.id === "appearance:theme:set:auto");
  expect(autoAction?.title).toBe("Use Auto Theme");
  expect(actions.some((action) => action.id === "appearance:theme:set:dark")).toBe(false);
});

test("appearance commands omit auto when auto preference is already selected", () => {
  const actions = getActions({ themePreference: "auto" });

  const themeSetCommandIds = actions
    .map((action) => action.id)
    .filter((id) => id.startsWith("appearance:theme:set:"));

  expect(themeSetCommandIds).toContain("appearance:theme:set:dark");
  expect(themeSetCommandIds).toContain("appearance:theme:set:light");
  expect(themeSetCommandIds).not.toContain("appearance:theme:set:auto");
});

test("buildCoreSources adds thinking effort command", () => {
  const actions = getActions({ getThinkingLevel: () => "medium" });
  const thinkingAction = actions.find((a) => a.id === "thinking:set-level");

  expect(thinkingAction).toBeDefined();
  expect(thinkingAction?.subtitle).toContain("Medium");
});

test("thinking effort options use the visible effective model", async () => {
  const actions = getActions({
    selectedWorkspaceState: {
      lifecycle: "active",
      goal: null,
      currentModel: "anthropic:claude-sonnet-4-5",
    } as unknown as WorkspaceState,
    getEffectiveComposerModel: () => "openai:gpt-6.1-sol",
  });
  const thinkingAction = actions.find((action) => action.id === "thinking:set-level");
  const thinkingField = thinkingAction?.prompt?.fields.find((field) => field.type === "select");
  if (thinkingField?.type !== "select") {
    throw new Error("Expected thinking effort select field");
  }
  const options = await thinkingField.getOptions({});

  expect(options.map((option) => option.id)).toEqual(["medium", "high", "xhigh", "max"]);
});

test("workspace switch commands include keywords for filtering", () => {
  const actions = getActions();
  const switchAction = actions.find((a) => a.id.startsWith("ws:switch:"));

  expect(switchAction).toBeDefined();
  expect(switchAction?.keywords).toBeDefined();
  // Keywords should include name, projectName for matching
  expect(switchAction?.keywords).toContain("feat-x");
  expect(switchAction?.keywords).toContain("a"); // projectName from mk()
});

test("workspace switch with title shows title as primary label", () => {
  const workspaceMetadata = new Map<string, FrontendWorkspaceMetadata>([
    [
      "w-titled",
      {
        id: "w-titled",
        name: "feature-branch",
        projectPath: "/proj",
        projectName: "my-project",
        namedWorkspacePath: "/proj/feature-branch",
        createdAt: "2024-01-01T00:00:00Z",
        runtimeConfig: DEFAULT_RUNTIME_CONFIG,
        title: "Fix login button styling",
      },
    ],
  ]);
  const actions = getActions({ workspaceMetadata });
  const switchAction = actions.find((a) => a.id === "ws:switch:w-titled");

  expect(switchAction).toBeDefined();
  // Title should be primary label
  expect(switchAction?.title).toContain("Fix login button styling");
  // Subtitle should include name and project
  expect(switchAction?.subtitle).toContain("feature-branch");
  expect(switchAction?.subtitle).toContain("my-project");
  // Keywords should include both title and name for filtering
  expect(switchAction?.keywords).toContain("feature-branch");
  expect(switchAction?.keywords).toContain("my-project");
  expect(switchAction?.keywords).toContain("Fix login button styling");
});

test("thinking effort command submits selected level", async () => {
  const onSetThinkingLevel = mock();
  const actions = getActions({ onSetThinkingLevel, getThinkingLevel: () => "low" });
  const thinkingAction = actions.find((a) => a.id === "thinking:set-level");

  expect(thinkingAction?.prompt).toBeDefined();
  await thinkingAction!.prompt!.onSubmit({ thinkingLevel: "high" });

  expect(onSetThinkingLevel).toHaveBeenCalledWith("w1", "high");
});

test("selected-workspace create action targets the workspace sub-project", async () => {
  const userProjects = new Map<string, ProjectConfig>([
    ["/repo/a", { workspaces: [] }],
    ["/repo/a/packages/api", { workspaces: [], parentProjectPath: "/repo/a", displayName: "API" }],
  ]);
  const workspaceMetadata = new Map<string, FrontendWorkspaceMetadata>([
    [
      "w1",
      {
        id: "w1",
        name: "feat-x",
        projectName: "a",
        projectPath: "/repo/a",
        subProjectPath: "/repo/a/packages/api",
        namedWorkspacePath: "/repo/a/feat-x",
        runtimeConfig: DEFAULT_RUNTIME_CONFIG,
      },
    ],
  ]);
  const onStartWorkspaceCreation = mock();
  const actions = getActions({ userProjects, workspaceMetadata, onStartWorkspaceCreation });
  const createAction = actions.find((action) => action.id === "ws:new");

  expect(createAction?.subtitle).toBe("for a / API");
  await createAction?.run();
  expect(onStartWorkspaceCreation).toHaveBeenCalledWith("/repo/a/packages/api");
});

test("selected scratch workspace omits the generic create-workspace action", () => {
  // A scratch chat's projectPath is its app-managed workdir, not a configured
  // project, so the generic action would target the wrong project.
  const workspaceMetadata = new Map<string, FrontendWorkspaceMetadata>([
    [
      "ws-scratch",
      {
        id: "ws-scratch",
        kind: "scratch",
        name: "scratch-1",
        projectName: "Scratch",
        projectPath: "/home/user/.mux/scratch/ws-scratch",
        namedWorkspacePath: "/home/user/.mux/scratch/ws-scratch",
        runtimeConfig: { type: "local" },
      },
    ],
  ]);
  const actions = getActions({
    workspaceMetadata,
    selectedWorkspace: {
      projectPath: "/home/user/.mux/scratch/ws-scratch",
      projectName: "Scratch",
      namedWorkspacePath: "/home/user/.mux/scratch/ws-scratch",
      workspaceId: "ws-scratch",
    },
  });

  expect(actions.find((action) => action.id === "ws:new")).toBeUndefined();
  expect(actions.find((action) => action.id === "ws:new-scratch")).toBeDefined();
});

test("sub-agents get the confirmed sub-agent removal instead of the plain remove (#5106)", async () => {
  const onRemoveSubagent = mock((_workspaceId: string, _title: string) => Promise.resolve());
  const onRemoveWorkspace = mock(() => Promise.resolve({ success: true }));
  const child: FrontendWorkspaceMetadata = {
    id: "child",
    name: "agent_exec_child",
    title: "Child task",
    parentWorkspaceId: "w1",
    projectName: "a",
    projectPath: "/repo/a",
    namedWorkspacePath: "/repo/a/agent_exec_child",
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
  };
  const actions = getActions({
    workspaceMetadata: new Map([["child", child]]),
    selectedWorkspace: {
      projectPath: "/repo/a",
      projectName: "a",
      namedWorkspacePath: child.namedWorkspacePath,
      workspaceId: "child",
    },
    onRemoveSubagent,
    onRemoveWorkspace,
  });

  expect(actions.find((action) => action.id === CommandIds.workspaceRemove())).toBeUndefined();
  await actions.find((action) => action.id === CommandIds.workspaceRemoveSubagent())?.run();
  expect(onRemoveSubagent).toHaveBeenCalledWith("child", "Child task");

  // Picking the sub-agent in the generic "Remove Workspace…" prompt takes the same path.
  const removeAny = actions.find((action) => action.id === CommandIds.workspaceRemoveAny());
  await removeAny?.prompt?.onSubmit({ workspaceId: "child" });
  expect(onRemoveSubagent).toHaveBeenCalledTimes(2);
  expect(onRemoveWorkspace).not.toHaveBeenCalled();
});

test("palette removal confirms with the workspace's runtime (#5204)", async () => {
  const confirmDialog = mock((_options: ConfirmDialogOptions) => Promise.resolve(false));
  const remote: FrontendWorkspaceMetadata = {
    id: "remote",
    name: "feature",
    projectName: "a",
    projectPath: "/repo/a",
    namedWorkspacePath: "/repo/a/feature",
    runtimeConfig: { type: "ssh", host: "build-box", srcBaseDir: "~/xum" },
  };
  const actions = getActions({
    workspaceMetadata: new Map([["remote", remote]]),
    selectedWorkspace: {
      projectPath: "/repo/a",
      projectName: "a",
      namedWorkspacePath: remote.namedWorkspacePath,
      workspaceId: "remote",
    },
    confirmDialog,
  });

  await actions.find((action) => action.id === CommandIds.workspaceRemove())?.run();
  const removeAny = actions.find((action) => action.id === CommandIds.workspaceRemoveAny());
  await removeAny?.prompt?.onSubmit({ workspaceId: "remote" });

  const expected = removeWorkspaceConfirmOptions("", remote).description;
  expect(expected).not.toBe(removeWorkspaceConfirmOptions("", { name: "feature" }).description);
  expect(confirmDialog.mock.calls.map(([options]) => options.description)).toEqual([
    expected,
    expected,
  ]);
});

test("buildCoreSources includes archive merged workspaces in project action", () => {
  const actions = getActions();
  const archiveAction = actions.find((a) => a.id === "ws:archive-merged-in-project");

  expect(archiveAction).toBeDefined();
  expect(archiveAction?.title).toBe("Archive Merged Workspaces in Project…");
});

test("archive merged workspaces prompt submits selected project", async () => {
  const onArchiveMergedWorkspacesInProject = mock(() => Promise.resolve());
  const actions = getActions({ onArchiveMergedWorkspacesInProject });
  const archiveAction = actions.find((a) => a.id === "ws:archive-merged-in-project");

  expect(archiveAction).toBeDefined();
  expect(archiveAction?.prompt).toBeDefined();

  // buildCoreSources uses confirm(...) in onSubmit.
  const originalConfirm = (globalThis as unknown as { confirm?: typeof confirm }).confirm;
  (globalThis as unknown as { confirm: typeof confirm }).confirm = () => true;
  try {
    await archiveAction!.prompt!.onSubmit({ projectPath: "/repo/a" });
  } finally {
    if (originalConfirm) {
      (globalThis as unknown as { confirm: typeof confirm }).confirm = originalConfirm;
    } else {
      delete (globalThis as unknown as { confirm?: typeof confirm }).confirm;
    }
  }

  expect(onArchiveMergedWorkspacesInProject).toHaveBeenCalledTimes(1);
  expect(onArchiveMergedWorkspacesInProject).toHaveBeenCalledWith("/repo/a");
});

test("multi-project workspace command triggers creation flow", async () => {
  const onStartMultiProjectWorkspaceCreation = mock();
  const actions = getActions({ onStartMultiProjectWorkspaceCreation });
  const multiProjectAction = actions.find((a) => a.id === "ws:new-multi-project");

  expect(multiProjectAction).toBeDefined();
  expect(multiProjectAction?.title).toBe("New Multi-Project Workspace");
  expect(multiProjectAction?.visible?.()).toBe(true);

  await multiProjectAction!.run();

  expect(onStartMultiProjectWorkspaceCreation).toHaveBeenCalledTimes(1);
});

test("multi-project workspace command hides itself when the experiment is disabled", async () => {
  const onStartMultiProjectWorkspaceCreation = mock();
  const actions = getActions({
    onStartMultiProjectWorkspaceCreation,
    multiProjectWorkspacesEnabled: false,
  });
  const multiProjectAction = actions.find((a) => a.id === "ws:new-multi-project");

  expect(multiProjectAction).toBeDefined();
  expect(multiProjectAction?.visible?.()).toBe(false);

  await multiProjectAction!.run();

  expect(onStartMultiProjectWorkspaceCreation).not.toHaveBeenCalled();
});

test("Login with Coder command opens providers expanded on Coder and starts the login", async () => {
  // Regression: the command must reach the login operation (expand the Coder
  // provider and start the OAuth flow via the one-shot hints consumed by
  // ProvidersSection), not merely open the generic Providers section.
  const onOpenSettings = mock();
  const actions = getActions({ onOpenSettings });
  const loginAction = actions.find((a) => a.title === "Settings: Login with Coder");

  expect(loginAction).toBeDefined();
  await loginAction!.run();

  expect(onOpenSettings).toHaveBeenCalledWith("providers", {
    expandProvider: "coder",
    startCoderLogin: true,
  });
});

test.each([
  ["Electron", ["stable", "nightly"]],
  ["server", ["stable", "nightly", "npm"]],
  ["unknown", []],
] satisfies Array<[string, UpdateChannel[]]>)(
  "update channel actions follow %s capabilities",
  (_runtime, supportedUpdateChannels) => {
    const actions = getActions({ onOpenAbout: mock(), supportedUpdateChannels });
    expect(actions.filter((a) => a.id.startsWith("update:channel:")).map((a) => a.id)).toEqual(
      supportedUpdateChannels.map(CommandIds.updateChannel)
    );
  }
);

test.each(["stable", "nightly", "npm"] as const)(
  "update commands persist %s before opening About and need an About opener",
  async (channel) => {
    const onOpenAbout = mock();
    const install = mock(() => Promise.resolve());
    let settleChannel!: () => void;
    const setChannel = mock(
      () =>
        new Promise<void>((resolve) => {
          settleChannel = resolve;
        })
    );
    const actions = getActions({
      onOpenAbout,
      api: createTestApiClient({ update: { install, setChannel } }),
      supportedUpdateChannels: ["stable", "nightly", "npm"],
    });
    await actions.find((a) => a.title === "Install Update and Restart")!.run();
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalledWith({ force: true });
    expect(onOpenAbout).toHaveBeenCalledTimes(1);
    await actions.find((a) => a.id === CommandIds.updateInstallForce())!.run();
    expect(install).toHaveBeenLastCalledWith({ force: true });
    expect(onOpenAbout).toHaveBeenCalledTimes(2);
    // About reads the channel when it opens, so the switch must persist before the dialog appears.
    const switchAction = actions.find((a) => a.id === CommandIds.updateChannel(channel));
    expect(switchAction).toBeDefined();
    const switched = switchAction!.run();
    expect(setChannel).toHaveBeenCalledWith({ channel });
    expect(onOpenAbout).toHaveBeenCalledTimes(2);
    settleChannel();
    await switched;
    expect(onOpenAbout).toHaveBeenCalledTimes(3);
    expect(getActions().some((a) => a.title === "Check for Updates")).toBe(false);
  }
);

test("Login with Coder command hides itself when a custom provider shadows the coder id", () => {
  // Regression: an upgraded install can carry a custom OpenAI-compatible
  // provider named "coder". ProvidersSection hides the OAuth block for
  // shadowed providers, so the login hint would either surface an invisible
  // "Set the deployment URL first" error or inject built-in OAuth credentials
  // into the custom provider's section. The command must follow the UI's
  // shadow handling and hide itself.
  const onOpenSettings = mock();
  const shadowed = getActions({
    onOpenSettings,
    providersConfig: {
      coder: { isCustom: true, baseUrl: "http://localhost:9000/v1" },
    } as unknown as Parameters<typeof buildCoreSources>[0]["providersConfig"],
  }).find((a) => a.title === "Settings: Login with Coder");
  expect(shadowed).toBeDefined();
  expect(shadowed?.visible?.()).toBe(false);

  // Built-in Coder (no shadow): visible, including when no config exists yet.
  const builtIn = getActions({
    onOpenSettings,
    providersConfig: {
      coder: { coderOauthSet: false },
    } as unknown as Parameters<typeof buildCoreSources>[0]["providersConfig"],
  }).find((a) => a.title === "Settings: Login with Coder");
  expect(builtIn?.visible?.()).toBe(true);

  const noConfig = getActions({ onOpenSettings }).find(
    (a) => a.title === "Settings: Login with Coder"
  );
  expect(noConfig?.visible?.()).toBe(true);
});

test("Disconnect Coder command revokes via RPC and is gated on a stored credential", async () => {
  // Regression: Disconnect must be keyboard-reachable and must key its
  // visibility off credential PRESENCE (coderOauthCredentialStored), not
  // routability — a blob minted for a previously configured deployment URL
  // must stay revocable.
  const disconnect = mock(() => Promise.resolve({ success: true as const, data: undefined }));
  const actions = getActions({
    api: createTestApiClient({ coderOauth: { disconnect } }),
    providersConfig: {
      coder: { coderOauthSet: false, coderOauthCredentialStored: true },
    } as unknown as Parameters<typeof buildCoreSources>[0]["providersConfig"],
  });
  const disconnectAction = actions.find((a) => a.title === "Settings: Disconnect Coder");

  expect(disconnectAction).toBeDefined();
  expect(disconnectAction?.visible?.()).toBe(true);
  await disconnectAction!.run();
  expect(disconnect).toHaveBeenCalledTimes(1);

  // Without a stored credential there is nothing to revoke: hidden.
  const hidden = getActions({
    providersConfig: {
      coder: { coderOauthSet: false, coderOauthCredentialStored: false },
    } as unknown as Parameters<typeof buildCoreSources>[0]["providersConfig"],
  }).find((a) => a.title === "Settings: Disconnect Coder");
  expect(hidden?.visible?.()).toBe(false);
});

test("Load Coder model catalog command reports the providers a load could not reach", async () => {
  await withTestWindow(async () => {
    // #5659: the load succeeds when only some providers fail, so a plain
    // success toast would hide them.
    const warning = "Model discovery failed for AI Gateway providers: openai (HTTP 502).";
    const outcomes = [{ warning }, {}];
    const refreshModels = mock(() =>
      Promise.resolve({ success: true as const, data: outcomes.shift() ?? {} })
    );
    const events = collectCommandEvents();
    try {
      const action = getActions({
        api: createTestApiClient({ coderOauth: { refreshModels } }),
        providersConfig: {
          coder: { coderOauthSet: true },
        } as unknown as Parameters<typeof buildCoreSources>[0]["providersConfig"],
      }).find((a) => a.title === "Settings: Load Coder model catalog");

      await action!.run();
      await action!.run();

      expect(events.receivedToasts.map((toast) => toast.type)).toEqual(["error", "success"]);
      expect(events.receivedToasts[0].message).toBe(warning);
    } finally {
      events.dispose();
    }
  });
});

test("project commands exclude system projects from options", async () => {
  const allProjects = new Map<string, ProjectConfig>([
    [
      "/repo/a",
      {
        workspaces: [{ path: "/repo/a/feat-x" }, { path: "/repo/a/feat-y" }],
      },
    ],
    [
      "/repo/a/packages/api",
      {
        workspaces: [],
        parentProjectPath: "/repo/a",
        displayName: "API",
      },
    ],
    ["/repo/system", { workspaces: [], projectKind: "system" }],
  ]);

  const userProjects = new Map(
    [...allProjects].filter(([, config]) => config.projectKind !== "system")
  );

  const actions = getActions({ userProjects });

  const createWorkspaceAction = actions.find((a) => a.title === "Create New Workspace in Project…");
  expect(createWorkspaceAction).toBeDefined();
  const createProjectField = createWorkspaceAction?.prompt?.fields[0];
  expect(createProjectField?.type).toBe("select");
  if (createProjectField?.type !== "select") {
    throw new Error("Create workspace command is missing project select options");
  }

  const createOptions = await createProjectField.getOptions({});
  expect(createOptions.map((option) => option.id)).toEqual(["/repo/a", "/repo/a/packages/api"]);
  expect(createOptions.find((option) => option.id === "/repo/a/packages/api")?.label).toBe(
    "a / API"
  );
  expect(createOptions.some((option) => option.id === "/repo/system")).toBe(false);

  const archiveAction = actions.find((a) => a.title === "Archive Merged Workspaces in Project…");
  expect(archiveAction).toBeDefined();
  const archiveProjectField = archiveAction?.prompt?.fields[0];
  expect(archiveProjectField?.type).toBe("select");
  if (archiveProjectField?.type !== "select") {
    throw new Error("Archive command is missing project select options");
  }

  const archiveOptions = await archiveProjectField.getOptions({});
  expect(archiveOptions.some((option) => option.id === "/repo/a/packages/api")).toBe(false);
  expect(archiveOptions.map((option) => option.id)).toEqual(["/repo/a"]);
  expect(archiveOptions.some((option) => option.id === "/repo/system")).toBe(false);
});

const makeGoalSnapshot = (
  status: "active" | "paused" | "budget_limited" | "complete",
  overrides: Partial<NonNullable<WorkspaceState["goal"]>> = {}
) => ({
  goalId: "00000000-0000-4000-8000-000000000001",
  status,
  objective: "Ship palette parity",
  budgetCents: 500,
  costCents: 125,
  turnsUsed: 2,
  turnCap: null,
  startedAtMs: 1_700_000_000_000,
  ...overrides,
});

type SetGoalResult = Awaited<ReturnType<APIClient["workspace"]["setGoal"]>>;

const makeGoalRecord = (status: "active" | "paused" | "budget_limited" | "complete") => ({
  version: 1 as const,
  goalId: "00000000-0000-4000-8000-000000000001",
  status,
  objective: "Ship palette parity",
  budgetCents: 500,
  turnCap: null,
  costCents: 125,
  turnsUsed: 2,
  attributedChildren: [],
  budgetLimitInjectedForGoalId: null,
  requireUserAcknowledgmentSinceMs: null,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000,
});

function makeWorkspaceState(goal: WorkspaceState["goal"]): WorkspaceState {
  return {
    name: "feat-x",
    messages: [],
    queuedMessage: null,
    heldInputs: [],
    canInterrupt: false,
    isCompacting: false,
    isStreamStarting: false,
    awaitingUserQuestion: false,
    loading: false,
    isTranscriptCaughtUp: true,
    transcriptReplayFailed: false,
    isHydratingTranscript: false,
    isTranscriptStale: false,
    isIncrementalCatchUp: false,
    hasOlderHistory: false,
    loadingOlderHistory: false,
    muxMessages: [],
    currentModel: null,
    currentThinkingLevel: null,
    recencyTimestamp: null,
    todos: [],
    loadedSkills: [],
    skillLoadErrors: [],
    agentStatus: undefined,
    activeWorkflowRunCount: 0,
    activeBashMonitorCount: 0,
    activeBashExitWakeCount: 0,
    lastAbortReason: null,
    pendingStreamStartTime: null,
    pendingStreamModel: null,
    runtimeStatus: null,
    autoRetryStatus: null,
    goal,
  };
}

const getVisibleGoalActions = (over: Partial<Parameters<typeof buildCoreSources>[0]> = {}) => {
  const sources = mk(over);
  return sources
    .flatMap((source) => source())
    .filter((action) => action.visible?.() ?? true)
    .filter((action) => action.title.startsWith("Goal:"));
};

const getVisibleGoalTitles = (over: Partial<Parameters<typeof buildCoreSources>[0]> = {}) =>
  getVisibleGoalActions(over)
    .map((action) => action.title)
    .sort();

test("goal palette commands are hidden when no workspace is selected", () => {
  expect(getVisibleGoalTitles({ selectedWorkspace: null })).toEqual([]);
});

test("goal palette commands are hidden for child task workspaces", () => {
  const childMetadata = new Map<string, FrontendWorkspaceMetadata>();
  childMetadata.set("child-ws", {
    id: "child-ws",
    name: "child-task",
    projectName: "a",
    projectPath: "/repo/a",
    namedWorkspacePath: "/repo/a/child-task",
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    parentWorkspaceId: "parent-ws",
  });

  expect(
    getVisibleGoalTitles({
      workspaceMetadata: childMetadata,
      selectedWorkspace: {
        projectPath: "/repo/a",
        projectName: "a",
        namedWorkspacePath: "/repo/a/child-task",
        workspaceId: "child-ws",
      },
    })
  ).toEqual([]);
});

test("goal palette commands only show set objective with no current goal", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(null),
    })
  ).toEqual(["Goal: Set objective"]);
});

test("goal palette commands match the Active lifecycle state", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("active")),
    })
  ).toEqual([
    "Goal: Clear",
    "Goal: Mark complete",
    "Goal: Open panel",
    "Goal: Pause",
    "Goal: Set objective",
  ]);
});

test("goal palette hides mutating lifecycle commands for pending goals", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(
        makeGoalSnapshot("active", { pendingPersistence: true })
      ),
    })
  ).toEqual(["Goal: Open panel", "Goal: Set objective"]);
});

test("goal palette commands match the Paused lifecycle state", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("paused")),
    })
  ).toEqual([
    "Goal: Clear",
    "Goal: Mark complete",
    "Goal: Open panel",
    "Goal: Resume",
    "Goal: Set objective",
  ]);
});

test("goal palette commands match the BudgetLimited lifecycle state", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("budget_limited")),
    })
  ).toEqual(["Goal: Clear", "Goal: Mark complete", "Goal: Open panel", "Goal: Set objective"]);
});

test("goal palette commands match the Complete lifecycle state", () => {
  expect(
    getVisibleGoalTitles({
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("complete")),
    })
  ).toEqual(["Goal: Clear", "Goal: Open panel", "Goal: Set objective"]);
});

test("goal set objective prompt treats blank budget as explicit no-budget", async () => {
  // The palette placeholder promises that blank means no budget; unlike the
  // slash-command path, there is no separate --no-budget flag in this prompt.
  const setGoalCalls: Array<Record<string, unknown>> = [];
  const sources = mk({
    selectedWorkspaceState: {
      lifecycle: "active",
      goal: null,
    } as unknown as WorkspaceState,
    api: createTestApiClient({
      config: {
        // Even with default budget settings, blank palette budget means no budget.
        getConfig: () =>
          Promise.resolve(
            createTestConfig({
              goalDefaults: {
                alwaysRequireExplicitBudget: true,
                defaultBudgetCents: 800,
                defaultTurnCap: 5,
              },
            })
          ),
      },
      workspace: {
        getGoal: () => Promise.resolve({ goal: null }),
        setGoal: (input) => {
          setGoalCalls.push(input);
          return Promise.resolve({
            success: true,
            data: {
              version: 1,
              goalId: "11111111-1111-4111-8111-111111111111",
              objective: input.objective ?? "",
              status: "active",
              budgetCents: input.budgetCents ?? null,
              turnCap: input.turnCap ?? null,
              costCents: 0,
              turnsUsed: 0,
              attributedChildren: [],
              createdAtMs: 1_000,
              updatedAtMs: 1_000,
              budgetLimitInjectedForGoalId: null,
              requireUserAcknowledgmentSinceMs: null,
              lastContinuationFiredAtMs: null,
            },
          });
        },
      },
    }),
  });
  const actions = sources.flatMap((s) => s());
  const setObjectiveAction = actions.find((action) => action.id === "goal:set-objective");
  expect(setObjectiveAction?.prompt?.onSubmit).toBeDefined();

  // Blank budget — palette should send explicit null instead of applying defaults.
  await setObjectiveAction?.prompt?.onSubmit?.({
    objective: "Ship the feature",
    budget: "",
  });

  expect(setGoalCalls.length).toBe(1);
  expect(setGoalCalls[0]).toMatchObject({
    objective: "Ship the feature",
    budgetCents: null,
    turnCap: 5,
  });
});

test("goal set objective prompt allows zero budget on unpriced model", async () => {
  const setGoal = mock(() =>
    Promise.resolve<SetGoalResult>({ success: true, data: makeGoalRecord("active") })
  );
  const actions = getVisibleGoalActions({
    api: createTestApiClient({
      config: { getConfig: mock(() => Promise.resolve(createTestConfig())) },
      providers: { getConfig: mock(() => Promise.resolve({})) },
      workspace: { getGoal: mock(() => Promise.resolve({ goal: null })), setGoal },
    }),
    selectedWorkspaceState: {
      ...makeWorkspaceState(null),
      currentModel: "custom:unpriced-model",
    },
  });

  const setObjectiveAction = actions.find((action) => action.id === "goal:set-objective");
  await setObjectiveAction!.prompt!.onSubmit({
    objective: "Track without dollar limit",
    budget: "0",
  });

  expect(setGoal).toHaveBeenCalledWith(
    expect.objectContaining({
      objective: "Track without dollar limit",
      budgetCents: null,
    })
  );
});

test("goal set objective prompt submits objective and parsed budget", async () => {
  const getGoal = mock(() => Promise.resolve({ goal: null }));
  const setGoal = mock(() =>
    Promise.resolve<SetGoalResult>({ success: true, data: makeGoalRecord("active") })
  );
  const actions = getVisibleGoalActions({
    api: createTestApiClient({
      workspace: { getGoal, setGoal },
    }),
    selectedWorkspaceState: makeWorkspaceState(null),
  });

  const setObjectiveAction = actions.find((action) => action.id === "goal:set-objective");
  expect(setObjectiveAction?.prompt?.fields.map((field) => field.name)).toEqual([
    "objective",
    "budget",
  ]);

  await setObjectiveAction!.prompt!.onSubmit({
    objective: "  Finish the feature  ",
    budget: "$5.25",
  });

  expect(setGoal).toHaveBeenCalledWith({
    workspaceId: "w1",
    objective: "Finish the feature",
    expectedGoalId: null,
    budgetCents: 525,
  });
});

test("goal set objective prompt blocks budgeted goals on unpriced selected model", async () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  markAiSelectionIntent("w1", "model", "custom:unpriced-model");

  try {
    const getGoal = mock(() => Promise.resolve({ goal: null }));
    const setGoal = mock(() =>
      Promise.resolve<SetGoalResult>({ success: true, data: makeGoalRecord("active") })
    );
    const state = makeWorkspaceState(null);
    state.currentModel = "openai:gpt-4o";
    const actions = getVisibleGoalActions({
      api: createTestApiClient({
        workspace: { getGoal, setGoal },
      }),
      selectedWorkspaceState: state,
    });

    const setObjectiveAction = actions.find((action) => action.id === "goal:set-objective");
    expect(setObjectiveAction?.prompt?.onSubmit).toBeDefined();

    await setObjectiveAction!.prompt!.onSubmit({
      objective: "Ship the feature",
      budget: "$5.25",
    });

    expect(setGoal).not.toHaveBeenCalled();
  } finally {
    resetAiSelectionIntentForTests();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("goal mark complete prompt submits completion summary", async () => {
  const getGoal = mock(() => Promise.resolve({ goal: makeGoalRecord("active") }));
  const setGoal = mock(() =>
    Promise.resolve<SetGoalResult>({ success: true, data: makeGoalRecord("complete") })
  );
  const actions = getVisibleGoalActions({
    api: createTestApiClient({
      workspace: { getGoal, setGoal },
    }),
    selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("active")),
  });

  const completeAction = actions.find((action) => action.id === "goal:mark-complete");
  expect(completeAction?.prompt?.fields.map((field) => field.name)).toEqual(["summary"]);

  await completeAction!.prompt!.onSubmit({ summary: "  Done and verified.  " });

  expect(setGoal).toHaveBeenCalledWith({
    workspaceId: "w1",
    status: "complete",
    completionSummary: "Done and verified.",
    expectedGoalId: "00000000-0000-4000-8000-000000000001",
  });
});

test("goal palette surfaces invalid transition messages without throwing", async () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;
  const alert = mock(() => undefined);
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;
  window.alert = alert;

  try {
    const setGoal = mock(() =>
      Promise.resolve<SetGoalResult>({
        success: false,
        error: { type: "invalid_transition", message: "Cannot complete a missing goal." },
      })
    );
    const actions = getVisibleGoalActions({
      api: createTestApiClient({
        workspace: {
          getGoal: mock(() => Promise.resolve({ goal: makeGoalRecord("active") })),
          setGoal,
        },
      }),
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("active")),
    });

    const completeAction = actions.find((action) => action.id === "goal:mark-complete");
    await completeAction!.prompt!.onSubmit({ summary: "Done." });

    expect(alert).toHaveBeenCalledWith("Cannot complete a missing goal.");
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("goal open panel command dispatches the right-sidebar goal event", async () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;

  const receivedWorkspaceIds: string[] = [];
  const handleOpenGoalTab = (event: Event) => {
    receivedWorkspaceIds.push((event as CustomEvent<{ workspaceId: string }>).detail.workspaceId);
  };
  window.addEventListener(CUSTOM_EVENTS.OPEN_GOAL_TAB, handleOpenGoalTab);

  try {
    const actions = getVisibleGoalActions({
      selectedWorkspaceState: makeWorkspaceState(makeGoalSnapshot("complete")),
    });
    const openPanelAction = actions.find((action) => action.id === "goal:open-panel");

    await openPanelAction!.run();

    expect(receivedWorkspaceIds).toEqual(["w1"]);
  } finally {
    window.removeEventListener(CUSTOM_EVENTS.OPEN_GOAL_TAB, handleOpenGoalTab);
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("buildCoreSources includes rebuild analytics database action with discoverable keywords", () => {
  const actions = getActions();
  const rebuildAction = actions.find((a) => a.id === "analytics:rebuild-database");

  expect(rebuildAction).toBeDefined();
  expect(rebuildAction?.title).toBe("Rebuild Analytics Database");
  expect(rebuildAction?.keywords).toContain("analytics");
  expect(rebuildAction?.keywords).toContain("rebuild");
  expect(rebuildAction?.keywords).toContain("recompute");
  expect(rebuildAction?.keywords).toContain("database");
  expect(rebuildAction?.keywords).toContain("stats");
});

test("toggle keep screen awake command is only offered in the desktop app", () => {
  const originalWindow = globalThis.window;
  const hasToggle = () => getActions().some((a) => a.id === "settings:toggle-keep-screen-awake");
  try {
    const testWindow = new GlobalWindow();
    globalThis.window = testWindow as unknown as Window & typeof globalThis;
    // Browser mode: no preload bridge.
    expect(hasToggle()).toBe(false);

    globalThis.window.api = { platform: "linux", versions: {} };
    expect(hasToggle()).toBe(true);
  } finally {
    globalThis.window = originalWindow;
  }
});

test("Fast and Ultrafast palette actions agree on the one current tier", () => {
  const subtitles = (fast: boolean, ultrafast: boolean) => {
    const actions = getActions({
      getEffectiveComposerModel: () => "openai:gpt-6.1-sol",
      providersConfig: { openai: { apiKeySet: true, isEnabled: true, isConfigured: true } },
      getRouteForModel: () => "direct",
      getFastMode: () => fast,
      getUltrafastMode: () => ultrafast,
    });
    const subtitle = (id: string) => actions.find((a) => a.id === id)?.subtitle;
    return [subtitle("thinking:toggle-fast-mode"), subtitle("thinking:toggle-ultrafast-mode")];
  };
  // The tiers are mutually exclusive; neither action may call the other's active tier Standard.
  const [fastWhileUltra, ultraWhileUltra] = subtitles(false, true);
  expect(fastWhileUltra).toBe(ultraWhileUltra);
  expect(fastWhileUltra).toContain("Ultrafast");
  const [fastWhileFast, ultraWhileFast] = subtitles(true, false);
  expect(fastWhileFast).toBe(ultraWhileFast);
  expect(ultraWhileFast).not.toContain("Ultrafast");
});

// #5791: config-backed toggles showed no current state, unlike the local-state toggles.
test("toggle keep screen awake shows the loaded config value", () => {
  const originalWindow = globalThis.window;
  globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
  globalThis.window.api = { platform: "linux", versions: {} };
  const subtitleWith = (value: boolean | undefined) =>
    getActions({ getKeepScreenAwake: () => value }).find(
      (a) => a.id === "settings:toggle-keep-screen-awake"
    )?.subtitle;
  try {
    expect(subtitleWith(true)).toBe("Current: On");
    expect(subtitleWith(false)).toBe("Current: Off");
    // Config not loaded yet: say what the toggle does, never guess a state.
    expect(subtitleWith(undefined)).toBe("Prevent display sleep while agents are working");
  } finally {
    globalThis.window = originalWindow;
  }
});

test("toggle keep screen awake command inverts the persisted config flag", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = new GlobalWindow() as unknown as Window & typeof globalThis;
  globalThis.window.api = { platform: "linux", versions: {} };
  try {
    let keepScreenAwake = false;
    const updateKeepScreenAwake = mock((input: { enabled: boolean }) => {
      keepScreenAwake = input.enabled;
      return Promise.resolve();
    });
    const actions = getActions({
      api: createTestApiClient({
        config: {
          getConfig: () => Promise.resolve(createTestConfig({ keepScreenAwake })),
          updateKeepScreenAwake,
        },
      }),
    });
    const toggleAction = actions.find((a) => a.id === "settings:toggle-keep-screen-awake");

    expect(toggleAction).toBeDefined();
    await toggleAction!.run();
    expect(updateKeepScreenAwake).toHaveBeenLastCalledWith({ enabled: true });

    // Reads the current backend value each time instead of tracking local state.
    await toggleAction!.run();
    expect(updateKeepScreenAwake).toHaveBeenLastCalledWith({ enabled: false });
    expect(keepScreenAwake).toBe(false);
  } finally {
    globalThis.window = originalWindow;
  }
});

test("toggle bash AI proxy command inverts the persisted config flag", async () => {
  let bashAiProxyEnabled = false;
  const updateBashAiProxyEnabled = mock((input: { enabled: boolean }) => {
    bashAiProxyEnabled = input.enabled;
    return Promise.resolve();
  });
  const actions = getActions({
    api: createTestApiClient({
      config: {
        getConfig: () => Promise.resolve(createTestConfig({ bashAiProxyEnabled })),
        updateBashAiProxyEnabled,
      },
    }),
  });
  const toggleAction = actions.find((a) => a.id === "settings:toggle-bash-ai-proxy");

  expect(toggleAction).toBeDefined();
  await toggleAction!.run();
  expect(updateBashAiProxyEnabled).toHaveBeenLastCalledWith({ enabled: true });
  await toggleAction!.run();
  expect(updateBashAiProxyEnabled).toHaveBeenLastCalledWith({ enabled: false });
  expect(bashAiProxyEnabled).toBe(false);
});

test("analytics rebuild command calls route and dispatches toast feedback", async () => {
  const rebuildDatabase = mock(() => Promise.resolve({ success: true, workspacesIngested: 4 }));

  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;

  const chatInputHost = document.createElement("div");
  chatInputHost.setAttribute("data-component", "ChatInputSection");
  document.body.appendChild(chatInputHost);

  const receivedToasts: Array<{
    type: "success" | "error";
    message: string;
    title?: string;
  }> = [];
  const handleToast = (event: Event) => {
    receivedToasts.push(
      (event as CustomEvent<{ type: "success" | "error"; message: string; title?: string }>).detail
    );
  };
  window.addEventListener(CUSTOM_EVENTS.ANALYTICS_REBUILD_TOAST, handleToast);

  try {
    const actions = getActions({
      api: createTestApiClient({
        workspace: {
          truncateHistory: () => Promise.resolve({ success: true, data: undefined }),
          interruptStream: () => Promise.resolve({ success: true, data: undefined }),
        },
        analytics: { rebuildDatabase },
      }),
    });
    const rebuildAction = actions.find((a) => a.id === "analytics:rebuild-database");

    expect(rebuildAction).toBeDefined();
    await rebuildAction!.run();

    expect(rebuildDatabase).toHaveBeenCalledWith({});
    expect(receivedToasts).toEqual([
      {
        type: "success",
        message: "Analytics database rebuilt successfully (4 workspaces ingested).",
      },
    ]);
  } finally {
    window.removeEventListener(CUSTOM_EVENTS.ANALYTICS_REBUILD_TOAST, handleToast);
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("analytics rebuild command falls back to alert when chat input toast host is unavailable", async () => {
  const rebuildDatabase = mock(() => Promise.resolve({ success: true, workspacesIngested: 1 }));

  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;

  const alertMock = mock(() => undefined);
  window.alert = alertMock as unknown as typeof window.alert;

  try {
    const actions = getActions({
      api: createTestApiClient({
        workspace: {
          truncateHistory: () => Promise.resolve({ success: true, data: undefined }),
          interruptStream: () => Promise.resolve({ success: true, data: undefined }),
        },
        analytics: { rebuildDatabase },
      }),
    });
    const rebuildAction = actions.find((a) => a.id === "analytics:rebuild-database");

    expect(rebuildAction).toBeDefined();
    await rebuildAction!.run();

    expect(rebuildDatabase).toHaveBeenCalledWith({});
    expect(alertMock).toHaveBeenCalledWith(
      "Analytics database rebuilt successfully (1 workspace ingested)."
    );
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("fast mode command is route-aware and keyboard accessible", async () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;

  try {
    const onToggleFastMode = mock(() => undefined);
    const directOpenAIActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "anthropic:claude-sonnet-4-5",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "openai:gpt-5.6-sol",
      providersConfig: {
        openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "direct",
      onToggleFastMode,
    });
    const fastAction = directOpenAIActions.find(
      (action) => action.id === "thinking:toggle-fast-mode"
    );

    expect(fastAction?.shortcutHint).toBeDefined();
    await fastAction?.run();
    expect(onToggleFastMode).toHaveBeenCalledTimes(1);

    const directXAIActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "xai:grok-4.5",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "xai:grok-4.5",
      providersConfig: {
        xai: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "direct",
      onToggleFastMode,
    });
    const xaiFastAction = directXAIActions.find(
      (action) => action.id === "thinking:toggle-fast-mode"
    );
    expect(xaiFastAction?.shortcutHint).toBeDefined();
    await xaiFastAction?.run();
    expect(onToggleFastMode).toHaveBeenCalledTimes(2);

    const creationScopeId = "project:/repo/a";
    const creationActions = getActions({
      selectedWorkspace: null,
      selectedWorkspaceState: null,
      creationScopeId,
      getEffectiveComposerModel: (scopeId) =>
        scopeId === creationScopeId ? "openai:gpt-5.6-sol" : "anthropic:claude-sonnet-4-5",
      providersConfig: {
        openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "direct",
      onToggleFastMode,
    });
    const creationFastAction = creationActions.find(
      (action) => action.id === "thinking:toggle-fast-mode"
    );
    expect(creationFastAction?.shortcutHint).toBeDefined();
    await creationFastAction?.run();
    expect(onToggleFastMode).toHaveBeenCalledTimes(3);

    const staleOpenAIActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "openai:gpt-5.6-sol",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "anthropic:claude-sonnet-4-5",
      providersConfig: {
        openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "direct",
    });
    expect(staleOpenAIActions.some((action) => action.id === "thinking:toggle-fast-mode")).toBe(
      false
    );

    const gatewayXAIActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "xai:grok-4.5",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "xai:grok-4.5",
      providersConfig: {
        xai: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "openrouter",
    });
    expect(gatewayXAIActions.some((action) => action.id === "thinking:toggle-fast-mode")).toBe(
      false
    );

    const unloadedActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "openai:gpt-5.6-sol",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "openai:gpt-5.6-sol",
      providersConfig: null,
      getRouteForModel: () => "direct",
    });
    expect(unloadedActions.some((action) => action.id === "thinking:toggle-fast-mode")).toBe(false);

    const gatewayActions = getActions({
      selectedWorkspaceState: {
        lifecycle: "active",
        goal: null,
        currentModel: "openai:gpt-6-astra",
      } as unknown as WorkspaceState,
      getEffectiveComposerModel: () => "openai:gpt-6-astra",
      providersConfig: {
        openai: { apiKeySet: false, isEnabled: true, isConfigured: false },
        openrouter: { apiKeySet: true, isEnabled: true, isConfigured: true },
      },
      getRouteForModel: () => "openrouter",
      onToggleFastMode,
    });
    const gatewayFastAction = gatewayActions.find(
      (action) => action.id === "thinking:toggle-fast-mode"
    );
    expect(gatewayFastAction?.shortcutHint).toBeDefined();
    await gatewayFastAction?.run();
    expect(onToggleFastMode).toHaveBeenCalledTimes(4);
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("workspace generate title command is available for the current workspace", () => {
  const actions = getActions({
    selectedWorkspace: {
      projectPath: "/repo/a",
      projectName: "a",
      namedWorkspacePath: "/repo/a/feat-x",
      workspaceId: "w1",
    },
  });

  expect(actions.some((action) => action.id === "ws:generate-title")).toBe(true);
});

test("workspace generate title command dispatches a title-generation request event", async () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;

  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;

  const receivedWorkspaceIds: string[] = [];
  const handleRequest = (event: Event) => {
    const detail = (event as CustomEvent<{ workspaceId: string }>).detail;
    receivedWorkspaceIds.push(detail.workspaceId);
  };

  window.addEventListener(CUSTOM_EVENTS.WORKSPACE_GENERATE_TITLE_REQUESTED, handleRequest);

  try {
    const actions = getActions();
    const generateTitleAction = actions.find((a) => a.id === "ws:generate-title");

    expect(generateTitleAction).toBeDefined();

    await generateTitleAction!.run();

    expect(receivedWorkspaceIds).toEqual(["w1"]);
  } finally {
    window.removeEventListener(CUSTOM_EVENTS.WORKSPACE_GENERATE_TITLE_REQUESTED, handleRequest);
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

/** Applies preference writes to the store snapshot so commands see their own toggles. */
function applyPreferenceWritesLocally() {
  const store = getAppConfigStore();
  const spy = spyOn(store, "updateUserPreferences").mockImplementation((patch) => {
    store.updateOptimistically({
      userPreferences: normalizeUserPreferences(applyMergePatch(getUserPreferences(), patch)),
    });
  });
  return () => {
    spy.mockRestore();
    store.updateOptimistically({ userPreferences: undefined });
  };
}

test("toggle flat chat list command flips the persisted sidebar setting", () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  const restorePreferences = applyPreferenceWritesLocally();

  try {
    const toggle = () => {
      const action = getActions().find((a) => a.id === "nav:toggle-flat-chat-list");
      expect(action).toBeDefined();
      void action!.run();
    };

    toggle();
    expect(getUserPreferences().ui?.sidebarFlatMode).toBe(true);
    expect(getActions().find((a) => a.id === "nav:toggle-flat-chat-list")?.subtitle).toContain(
      "Flat"
    );
    toggle();
    expect(getUserPreferences().ui?.sidebarFlatMode).toBe(false);
  } finally {
    restorePreferences();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("toggle hide sub-agents command flips the persisted sidebar setting", () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  const restorePreferences = applyPreferenceWritesLocally();

  try {
    const toggle = () => {
      const action = getActions().find((a) => a.id === "nav:toggle-hide-subagents");
      expect(action).toBeDefined();
      void action!.run();
    };

    toggle();
    expect(getUserPreferences().ui?.sidebarHideSubAgents).toBe(true);

    const rebuilt = getActions().find((a) => a.id === "nav:toggle-hide-subagents");
    expect(rebuilt?.subtitle).toContain("Hidden");
    toggle();
    expect(getUserPreferences().ui?.sidebarHideSubAgents).toBe(false);
  } finally {
    restorePreferences();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test.each(["coder", "openrouter", "direct"])(
  "Pro palette uses the effective %s route instead of stale settings routing",
  async (route) =>
    withTestWindow(() => {
      const model = "coder:prod-openai/gpt-6-astra";
      const resolveEffectiveRoute = mock((selection: string) => {
        expect(selection).toBe(model);
        return route;
      });
      const actions = getActions({
        getEffectiveComposerModel: () => model,
        providersConfig: {
          openai: { apiKeySet: true, isEnabled: true, isConfigured: true },
          coder: {
            apiKeySet: false,
            isEnabled: true,
            isConfigured: true,
            discoveredProviders: [{ name: "prod-openai", type: "openai" }],
          },
        },
        getRouteForModel: () => "direct",
        getEffectiveRouteForModel: resolveEffectiveRoute,
      });
      expect(actions.some((action) => action.id === "thinking:toggle-pro-reasoning")).toBe(
        route !== "openrouter"
      );
      expect(resolveEffectiveRoute).toHaveBeenCalled();
    })
);

test.each([
  {
    name: "supported model with the setting on",
    model: "openai:gpt-6.1-sol",
    enabled: true,
    route: "direct",
    shown: true,
  },
  {
    name: "setting off",
    model: "openai:gpt-6.1-sol",
    enabled: false,
    route: "direct",
    shown: false,
  },
  {
    name: "unsupported model",
    model: "openai:gpt-6-luna",
    enabled: true,
    route: "direct",
    shown: false,
  },
  {
    // Coder OpenAI instances deliver Pro but not the direct-only Cyber field.
    name: "Coder gateway route",
    model: "coder:prod-openai/gpt-6-astra",
    enabled: true,
    route: "coder",
    shown: false,
  },
])("Cyber palette command gating: $name", async (testCase) =>
  withTestWindow(async () => {
    const onToggleReasoningMode = mock((_workspaceId: string, _mode: string) => undefined);
    const actions = getActions({
      getEffectiveComposerModel: () => testCase.model,
      providersConfig: {
        openai: {
          apiKeySet: true,
          isEnabled: true,
          isConfigured: true,
          ...(testCase.enabled ? { cyberModelEnabled: true } : {}),
        },
        coder: {
          apiKeySet: false,
          isEnabled: true,
          isConfigured: true,
          discoveredProviders: [{ name: "prod-openai", type: "openai" }],
        },
      },
      getRouteForModel: () => testCase.route,
      getEffectiveRouteForModel: () => testCase.route,
      onToggleReasoningMode,
    });
    const cyberAction = actions.find((action) => action.id === CommandIds.toggleCyberReasoning());

    expect(cyberAction != null).toBe(testCase.shown);
    if (!cyberAction) return;
    await cyberAction.run();
    await actions.find((action) => action.id === CommandIds.toggleProReasoning())?.run();
    expect(onToggleReasoningMode.mock.calls).toEqual([
      ["w1", "cyber"],
      ["w1", "pro"],
    ]);
  })
);

test("plugin component action only targets present managed installs without mutation", async () => {
  const openSettings = mock(() => undefined);
  const api = createMockORPCClient({
    agentPlugins: {
      items: [
        {
          name: "managed",
          location: "/plugins/managed",
          managed: true,
          present: true,
          skillCount: 1,
          mcpServerCount: 0,
        },
        {
          name: "missing",
          location: "/plugins/missing",
          managed: true,
          present: false,
          skillCount: 0,
          mcpServerCount: 0,
        },
        {
          name: "unmanaged",
          location: "/plugins/unmanaged",
          managed: false,
          present: true,
          skillCount: 1,
          mcpServerCount: 0,
        },
      ],
    },
  });
  const mutation = mock(() =>
    Promise.resolve({ success: false as const, error: "Must use the chooser" })
  );
  api.agentPlugins.setComponents = mutation;
  const action = mk({ api, onOpenSettings: openSettings })
    .flatMap((source) => source())
    .find((action) => action.id === CommandIds.pluginsManageComponents());
  const field = action?.prompt?.fields[0];
  if (field?.type !== "select" || !action?.prompt)
    throw new Error("Expected component plugin picker");
  expect((await field.getOptions({})).map((option) => option.id)).toEqual(["managed"]);
  consumePendingPluginsSectionIntent();
  await action.prompt.onSubmit({ pluginName: "managed" });
  expect(consumePendingPluginsSectionIntent()).toEqual({
    type: "manage-components",
    name: "managed",
  });
  const received: PluginsSectionIntent[] = [];
  const unsubscribe = subscribePluginsSectionIntents((intent) => received.push(intent));
  try {
    await action.prompt.onSubmit({ pluginName: "managed" });
    expect(received).toEqual([{ type: "manage-components", name: "managed" }]);
    expect(consumePendingPluginsSectionIntent()).toBeNull();
    expect(mutation).not.toHaveBeenCalled();
    expect(openSettings).toHaveBeenCalledWith("plugins");
  } finally {
    unsubscribe();
  }
});

test("plugin hook review action opens the hooks panel of a present managed install", async () => {
  const openSettings = mock(() => undefined);
  const plugin = (name: string, present: boolean) => ({
    name,
    location: `/plugins/${name}`,
    managed: true,
    present,
    skillCount: 0,
    mcpServerCount: 0,
  });
  const api = createMockORPCClient({
    agentPlugins: { items: [plugin("managed", true), plugin("missing", false)] },
  });
  const action = mk({ api, onOpenSettings: openSettings })
    .flatMap((source) => source())
    .find((action) => action.id === CommandIds.pluginsReviewHooks());
  const field = action?.prompt?.fields[0];
  if (field?.type !== "select" || !action?.prompt) throw new Error("Expected hook review picker");
  expect((await field.getOptions({})).map((option) => option.id)).toEqual(["managed"]);
  consumePendingPluginsSectionIntent();
  await action.prompt.onSubmit({ pluginName: "managed" });
  expect(consumePendingPluginsSectionIntent()).toEqual({ type: "review-hooks", name: "managed" });
  expect(openSettings).toHaveBeenCalledWith("plugins");
});

describe("Open Server Window palette action", () => {
  const makeBridge = (result: OpenLocalServerResult) =>
    ({
      getState: () => Promise.resolve({ status: "disconnected" as const, serverUrl: null }),
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      onStateChanged: () => () => undefined,
      openLocalServer: mock(() => Promise.resolve(result)),
      onOpenServerWindowRequested: () => () => undefined,
    }) satisfies RemoteConnectionApi;

  test("is only offered in the desktop window, which has the remote connection bridge", () => {
    const ids = (over: Partial<Parameters<typeof buildCoreSources>[0]>) =>
      getActions({ onOpenSettings: mock(), ...over }).map((action) => action.id);
    expect(ids({})).not.toContain(CommandIds.openServerWindow());
    expect(ids({ remoteConnection: makeBridge({ status: "shown" }) })).toContain(
      CommandIds.openServerWindow()
    );
  });

  test("shows Remote Connection settings only when the server window could not be shown", async () => {
    for (const [result, expectedSettingsCalls] of [
      [{ status: "shown" }, 0],
      [{ status: "unavailable" }, 1],
    ] satisfies Array<[OpenLocalServerResult, number]>) {
      const onOpenSettings = mock();
      const remoteConnection = makeBridge(result);
      const action = getActions({ onOpenSettings, remoteConnection }).find(
        (candidate) => candidate.id === CommandIds.openServerWindow()
      );
      await action!.run();
      expect(remoteConnection.openLocalServer).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).toHaveBeenCalledTimes(expectedSettingsCalls);
      if (expectedSettingsCalls) expect(onOpenSettings).toHaveBeenCalledWith("remote-connection");
    }
  });
});

describe("Implement Latest Plan palette action (#4963)", () => {
  test("asks the latest plan card to run, and says so when no card started it", async () => {
    await withTestWindow(async () => {
      const action = getActions().find(
        (candidate) => candidate.id === CommandIds.chatRunLatestPlanAction()
      );
      expect(action).toBeDefined();
      const events = collectCommandEvents();
      try {
        // No card handled the request (no plan, or its action is disabled).
        await action!.run();
        expect(events.receivedToasts.map((toast) => toast.type)).toEqual(["error"]);

        // The selected workspace's card starts its action and marks the request handled.
        const requests: string[] = [];
        const card = (event: Event) => {
          const { detail } = event as CustomEvent<{ workspaceId: string; handled: boolean }>;
          requests.push(detail.workspaceId);
          detail.handled = true;
        };
        window.addEventListener(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, card);
        await action!.run();
        window.removeEventListener(CUSTOM_EVENTS.RUN_LATEST_PLAN_ACTION, card);
        expect(requests).toEqual(["w1"]);
        expect(events.receivedToasts).toHaveLength(1);
      } finally {
        events.dispose();
      }
    });
  });
});

describe("Focus Background Processes palette action (#5197)", () => {
  test("asks the selected workspace's strip to take focus, and says so when there is none", async () => {
    await withTestWindow(async () => {
      const action = getActions().find(
        (candidate) => candidate.id === CommandIds.chatFocusBackgroundProcesses()
      );
      expect(action).toBeDefined();
      const events = collectCommandEvents();
      try {
        // No strip handled the request (no running processes).
        await action!.run();
        expect(events.receivedToasts.map((toast) => toast.type)).toEqual(["error"]);

        const requests: string[] = [];
        const strip = (event: Event) => {
          const { detail } = event as CustomEvent<{ workspaceId: string; handled: boolean }>;
          requests.push(detail.workspaceId);
          detail.handled = true;
        };
        window.addEventListener(CUSTOM_EVENTS.FOCUS_BACKGROUND_PROCESSES, strip);
        await action!.run();
        window.removeEventListener(CUSTOM_EVENTS.FOCUS_BACKGROUND_PROCESSES, strip);
        expect(requests).toEqual(["w1"]);
        expect(events.receivedToasts).toHaveLength(1);
      } finally {
        events.dispose();
      }
    });
  });
});

test("the status page / chat switch needs the Agent interface view and hides without a status page", () => {
  const find = (agentInterfaceViewEnabled: boolean) =>
    getActions({ agentInterfaceViewEnabled }).find(
      (action) => action.id === "nav:toggle-agent-interface-view"
    );
  expect(find(false)).toBeUndefined();
  // No status page has been listed for the workspace, so there is nothing to switch to.
  expect(find(true)?.visible?.()).toBe(false);
});

test("artifact palette commands follow the experiment and pin the typed path", async () => {
  expect(getActions().some((action) => action.id === CommandIds.navOpenFileAsArtifact())).toBe(
    false
  );

  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;
  try {
    const pinned: string[] = [];
    const api = createTestApiClient({
      artifacts: {
        pinFile: (input: { workspaceId: string; path: string }) => {
          pinned.push(`${input.workspaceId}:${input.path}`);
          return Promise.resolve({ success: true as const, data: { path: input.path } });
        },
      },
    });
    const opened: unknown[] = [];
    window.addEventListener(CUSTOM_EVENTS.OPEN_ARTIFACT, (event) =>
      opened.push((event as CustomEvent).detail)
    );
    const actions = getActions({ artifactsEnabled: true, api });
    expect(actions.some((action) => action.id === CommandIds.navOpenArtifacts())).toBe(true);
    const openFile = actions.find((action) => action.id === CommandIds.navOpenFileAsArtifact());
    // The exact bytes: `docs/report.md ` and `docs/report.md` are different files.
    await openFile?.prompt?.onSubmit({ path: "docs/report.md " });
    expect(pinned).toEqual(["w1:docs/report.md "]);
    expect(opened).toEqual([{ workspaceId: "w1", path: "docs/report.md ", pinned: true }]);
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.CustomEvent = originalCustomEvent;
  }
});

test("Report slowness exists only with the flight recorder experiment and toasts its outcome", async () => {
  await withTestWindow(async () => {
    const id = CommandIds.perfReportSlowness();
    expect(getActions({ perfFlightRecorderEnabled: false }).some((a) => a.id === id)).toBe(false);

    let calls = 0;
    const api = createTestApiClient({
      perfReports: {
        create: () =>
          ++calls === 1
            ? Promise.resolve({
                dir: "/home/u/.xum/perf/reports/r1",
                revealed: true,
                includedCaptures: 1,
                skippedCaptures: 0,
                totalBytes: 10,
              })
            : Promise.reject(new Error("a slowness report is already being written")),
      },
    });
    const action = getActions({ perfFlightRecorderEnabled: true, api }).find((a) => a.id === id);
    const events = collectCommandEvents();
    try {
      await action?.run();
      // A failed report must surface as a toast, never as a thrown palette action.
      await action?.run();
    } finally {
      events.dispose();
    }
    expect(events.receivedToasts.map((toast) => toast.type)).toEqual(["success", "error"]);
    expect(events.receivedToasts[0]?.message).toContain("/home/u/.xum/perf/reports/r1");
    expect(events.receivedToasts[1]?.message).toBe("a slowness report is already being written");
  });
});

test("Report slowness ignores a repeat press while a report is being written", async () => {
  await withTestWindow(async () => {
    const dir = "/srv/xum/perf/reports/r2";
    let calls = 0;
    let finish: () => void = () => undefined;
    const api = createTestApiClient({
      perfReports: {
        create: () => {
          calls++;
          return new Promise((resolve) => {
            finish = () =>
              resolve({
                dir,
                revealed: false,
                includedCaptures: 0,
                skippedCaptures: 0,
                totalBytes: 1,
              });
          });
        },
      },
    });
    const action = getActions({ perfFlightRecorderEnabled: true, api }).find(
      (a) => a.id === CommandIds.perfReportSlowness()
    );
    const events = collectCommandEvents();
    try {
      const first = action?.run();
      await action?.run();
      finish();
      await first;
    } finally {
      events.dispose();
    }
    // One report, and its toast offers the path for copying (the backend's "in progress"
    // refusal would only be replaced by this toast a moment later).
    expect(calls).toBe(1);
    expect(events.receivedToasts).toMatchObject([{ type: "success", copyText: dir }]);
  });
});

test("Report slowness keeps the path copyable when no toast host is mounted", async () => {
  await withTestWindow(async () => {
    // Root shell or project page in `xum server`: no chat input, so no toast host.
    document.querySelector('[data-component="ChatInputSection"]')?.remove();
    const prompts: Array<[string | undefined, string | undefined]> = [];
    const alerts: string[] = [];
    window.prompt = (message?: string, defaultValue?: string) => {
      prompts.push([message, defaultValue]);
      return null;
    };
    window.alert = (message?: unknown) => {
      alerts.push(String(message));
    };
    const dir = "/srv/xum/perf/reports/r3";
    const api = createTestApiClient({
      perfReports: {
        create: () =>
          Promise.resolve({
            dir,
            revealed: false,
            includedCaptures: 0,
            skippedCaptures: 0,
            totalBytes: 1,
          }),
      },
    });
    const action = getActions({ perfFlightRecorderEnabled: true, api }).find(
      (a) => a.id === CommandIds.perfReportSlowness()
    );
    await action?.run();
    expect(alerts).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.[1]).toBe(dir);
  });
});

describe("session tape palette commands", () => {
  const ids = [CommandIds.sessionTapesSave(), CommandIds.sessionTapesReveal()];

  test("appear only while the experiment is on", () => {
    const shown = (over: Partial<Parameters<typeof buildCoreSources>[0]>) =>
      getActions(over)
        .map((action) => action.id)
        .filter((id) => ids.includes(id as (typeof ids)[number]));
    expect(shown({})).toEqual([]);
    expect(shown({ sessionTapesEnabled: false })).toEqual([]);
    expect(shown({ sessionTapesEnabled: true })).toEqual(ids);
  });

  test("save reports the count and folder, once per run; reveal failures surface", async () => {
    await withTestWindow(async () => {
      const events = collectCommandEvents();
      try {
        let release = () => undefined as void;
        const saveOpen = mock(
          () =>
            new Promise<{
              written: number;
              failed: Array<{ tape: string; error: string }>;
              dir: string;
            }>((resolve) => {
              release = () => resolve({ written: 3, failed: [], dir: "/root/perf/tapes" });
            })
        );
        const api = createTestApiClient({
          sessionTapes: {
            saveOpen,
            revealFolder: () => Promise.reject(new Error("no file manager")),
          },
        });
        const actions = getActions({ sessionTapesEnabled: true, api });
        const save = actions.find((action) => action.id === CommandIds.sessionTapesSave());
        const reveal = actions.find((action) => action.id === CommandIds.sessionTapesReveal());

        const first = save?.run();
        // A second press while the first save runs is ignored.
        await save?.run();
        release();
        await first;
        expect(saveOpen).toHaveBeenCalledTimes(1);
        expect(events.receivedToasts).toHaveLength(1);
        expect(events.receivedToasts[0].type).toBe("success");
        expect(events.receivedToasts[0].message).toContain("3");
        expect(events.receivedToasts[0].message).toContain("/root/perf/tapes");

        // A failed reveal is an error toast, not an unhandled rejection from the palette.
        await reveal?.run();
        expect(events.receivedToasts[1]).toMatchObject({ type: "error" });
        expect(events.receivedToasts[1].message).toContain("no file manager");
      } finally {
        events.dispose();
      }
    });
  });

  test("save names each tape that failed to write, even when none was written", async () => {
    await withTestWindow(async () => {
      const events = collectCommandEvents();
      try {
        const failed = [{ tape: "a.jsonl", error: "EACCES: permission denied" }];
        // First save writes one tape besides the failure; the second writes none.
        let calls = 0;
        const api = createTestApiClient({
          sessionTapes: {
            saveOpen: () =>
              Promise.resolve({ written: calls++ === 0 ? 1 : 0, failed, dir: "/root/perf/tapes" }),
            revealFolder: () => Promise.reject(new Error("unused")),
          },
        });
        const save = getActions({ sessionTapesEnabled: true, api }).find(
          (action) => action.id === CommandIds.sessionTapesSave()
        );

        await save?.run();
        await save?.run();
        expect(events.receivedToasts).toHaveLength(2);
        for (const toast of events.receivedToasts) {
          // Errors stay on screen until dismissed, so the failure cannot be missed.
          expect(toast.type).toBe("error");
          expect(toast.message).toContain("a.jsonl");
          expect(toast.message).toContain("EACCES: permission denied");
          expect(toast.message).toContain("/root/perf/tapes");
        }
        expect(events.receivedToasts[0].message).toContain("Saved 1 session tape");
        // "Nothing was open" must not be reported when a write failed.
        expect(events.receivedToasts[1].message).not.toContain("No open session tapes");
      } finally {
        events.dispose();
      }
    });
  });
});

describe("Right Sidebar: New Tab palette action", () => {
  test("asks the workspace's sidebar to open the New tab (which also focuses its launcher)", async () => {
    await withTestWindow(() => {
      const action = getActions().find(
        (candidate) => candidate.id === CommandIds.navRightSidebarNewTab()
      );
      const requests: string[] = [];
      const record = (event: Event) =>
        requests.push((event as CustomEvent<{ workspaceId: string }>).detail.workspaceId);
      window.addEventListener(CUSTOM_EVENTS.OPEN_NEW_SIDEBAR_TAB, record);
      try {
        void action!.run();
        expect(requests).toEqual(["w1"]);
      } finally {
        window.removeEventListener(CUSTOM_EVENTS.OPEN_NEW_SIDEBAR_TAB, record);
      }
    });
  });
});

describe("explicit sidebar navigation from a collapsed chat", () => {
  test.each([null, true])("Instructions opens with collapse preference %s", async (collapsed) => {
    await withTestWindow(() => {
      updatePersistedState(getRightSidebarCollapsedKey("w1"), collapsed);
      focusInstructionsTab("w1");
      expect(readPersistedState(getRightSidebarCollapsedKey("w1"), true)).toBe(false);
      expect(getFocusedActiveTab(readRightSidebarLayout("w1"), "new")).toBe("instructions");
    });
  });

  // The sidebar moves focus there (tests/ui/layout/rightSidebar.test.ts).
  test("Add Tool and the splits ask the sidebar to focus the tab they showed", async () => {
    await withTestWindow(async () => {
      const requests: unknown[] = [];
      const record = (event: Event) => requests.push((event as CustomEvent).detail);
      window.addEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
      try {
        const actions = getActions();
        const find = (id: string) => actions.find((entry) => entry.id === id)!;
        await find(CommandIds.navRightSidebarSplitVertical()).run();
        // The split's new pane holds a New tab, which Add Tool then replaces with the tool.
        const newPane = readRightSidebarLayout("w1").focusedTabsetId;
        await find(CommandIds.navRightSidebarAddTool()).prompt!.onSubmit({ tool: "review" });
        expect(requests).toEqual([
          { workspaceId: "w1", tabsetId: newPane, tab: "new" },
          { workspaceId: "w1", tabsetId: newPane, tab: "review" },
        ]);
      } finally {
        window.removeEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
      }
    });
  });

  // A refused layout write (localStorage full, or setItem throwing) changes nothing on screen, so
  // a focus request would move focus to the tab the focused pane showed before. A request that
  // the old layout already shows still gets focus.
  test("a refused layout write sends a focus request only when the screen already shows it", async () => {
    await withTestWindow(async () => {
      const layoutKey = getRightSidebarLayoutKey("w1");
      // Every layout write throws, like setItem when storage is blocked (SecurityError).
      class LayoutRefusingStorage extends QuotaLimitedStorage {
        override setItem(key: string, value: string): void {
          if (key === layoutKey)
            throw new DOMException("The operation is insecure.", "SecurityError");
          super.setItem(key, value);
        }
      }
      const storage = new LayoutRefusingStorage(Number.POSITIVE_INFINITY);
      // A terminal session to focus, behind the Stats tab.
      const before = selectOrAddTab(
        getDefaultRightSidebarLayoutState("terminal:session-1"),
        "costs"
      );
      storage.seed(layoutKey, JSON.stringify(before));
      Object.defineProperty(window, "localStorage", { configurable: true, value: storage });

      const requests: unknown[] = [];
      const record = (event: Event) => requests.push((event as CustomEvent).detail);
      window.addEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
      const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const actions = getActions();
        const find = (id: string) => actions.find((entry) => entry.id === id)!;
        const addTool = (tool: string) =>
          find(CommandIds.navRightSidebarAddTool()).prompt!.onSubmit({ tool });
        await find(CommandIds.navRightSidebarSplitVertical()).run();
        await addTool("review");
        await find(CommandIds.navRightSidebarFocusTerminal()).run();
        // Nothing was stored, and none of these three would have shown its target.
        expect(readRightSidebarLayout("w1")).toEqual(before);
        expect(requests).toEqual([]);

        // Stats is already the focused pane's tab: the request still gets focus there.
        await addTool("costs");
        expect(requests).toEqual([
          { workspaceId: "w1", tabsetId: before.focusedTabsetId, tab: "costs" },
        ]);
      } finally {
        consoleError.mockRestore();
        window.removeEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
      }
    });
  });

  test.each([null, true])("Add Tool opens with collapse preference %s", async (collapsed) => {
    await withTestWindow(async () => {
      updatePersistedState(getRightSidebarCollapsedKey("w1"), collapsed);
      const action = getActions().find((entry) => entry.id === CommandIds.navRightSidebarAddTool());
      await action!.prompt!.onSubmit({ tool: "review" });
      expect(readPersistedState(getRightSidebarCollapsedKey("w1"), true)).toBe(false);
      const layout = readRightSidebarLayout("w1");
      expect(layout.root).toMatchObject({ tabs: ["review"], activeTab: "review" });
    });
  });

  test.each(["horizontal", "vertical"] as const)(
    "splitting %s reveals the panes",
    async (direction) => {
      await withTestWindow(async () => {
        const id =
          direction === "horizontal"
            ? CommandIds.navRightSidebarSplitHorizontal()
            : CommandIds.navRightSidebarSplitVertical();
        await getActions()
          .find((entry) => entry.id === id)!
          .run();
        expect(readPersistedState(getRightSidebarCollapsedKey("w1"), true)).toBe(false);
        expect(readRightSidebarLayout("w1").root).toMatchObject({ type: "split", direction });
      });
    }
  );

  test.each(["focus", "add"])(
    "%s terminal reveals an existing session, but does not create one",
    async (actionType) => {
      await withTestWindow(async () => {
        const actions = getActions();
        const run = async () => {
          if (actionType === "focus") {
            await actions
              .find((entry) => entry.id === CommandIds.navRightSidebarFocusTerminal())!
              .run();
          } else {
            await actions
              .find((entry) => entry.id === CommandIds.navRightSidebarAddTool())!
              .prompt!.onSubmit({ tool: "terminal" });
          }
        };
        const focusRequests: unknown[] = [];
        const record = (event: Event) => focusRequests.push((event as CustomEvent).detail);
        window.addEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
        try {
          await run();
          // With no session there is nothing to focus: leave the new chat collapsed.
          expect(readPersistedState(getRightSidebarCollapsedKey("w1"), true)).toBe(true);
          expect(focusRequests).toEqual([]);
          const layout = selectOrAddTab(
            getDefaultRightSidebarLayoutState("terminal:session-1"),
            "costs"
          );
          updatePersistedState(getRightSidebarLayoutKey("w1"), layout);
          await run();
          expect(readPersistedState(getRightSidebarCollapsedKey("w1"), true)).toBe(false);
          expect(getFocusedActiveTab(readRightSidebarLayout("w1"), "new")).toBe(
            "terminal:session-1"
          );
          // The sidebar hands the terminal the keyboard.
          expect(focusRequests).toEqual([
            { workspaceId: "w1", tabsetId: layout.focusedTabsetId, tab: "terminal:session-1" },
          ]);
        } finally {
          window.removeEventListener(CUSTOM_EVENTS.FOCUS_SIDEBAR_TAB, record);
        }
      });
    }
  );
});

describe("Right Sidebar: Add Tool palette action (#5767)", () => {
  test("Stats also asks to show the Stats tab full-screen; other tools do not", async () => {
    await withTestWindow(async () => {
      const action = getActions().find(
        (candidate) => candidate.id === CommandIds.navRightSidebarAddTool()
      );
      expect(action?.prompt).toBeDefined();
      const requests: string[] = [];
      const record = (event: Event) =>
        requests.push((event as CustomEvent<{ workspaceId: string }>).detail.workspaceId);
      window.addEventListener(CUSTOM_EVENTS.OPEN_STATS_DIALOG, record);
      try {
        await action!.prompt!.onSubmit({ tool: "review" });
        expect(requests).toEqual([]);
        // WorkspaceMenuBar decides whether the sidebar is hidden (WorkspaceMenuBar.test.tsx).
        await action!.prompt!.onSubmit({ tool: "costs" });
        expect(requests).toEqual(["w1"]);
      } finally {
        window.removeEventListener(CUSTOM_EVENTS.OPEN_STATS_DIALOG, record);
      }
    });
  });
});

test("app view entries tell several calls of one tool apart", () => {
  const call = (toolCallId: string, args: unknown) => ({
    type: "tool",
    toolCallId,
    toolName: "dice_show_dice_board",
    args,
    status: "completed",
    mcpServer: {
      connection: { key: "dice", transport: "stdio" },
      identity: { name: "dice", version: "1.0.0" },
      source: "connection",
      app: { resourceUri: "ui://dice/board.html" },
    },
  });
  const actions = getActions({
    mcpAppsEnabled: true,
    selectedWorkspaceState: {
      messages: [call("a", { count: 2 }), call("b", { count: 4 }), call("c", { count: 4 })],
    } as unknown as WorkspaceState,
  });
  const subtitles = ["a", "b", "c"].map(
    (id) => actions.find((a) => a.id === CommandIds.navOpenAppView(id))?.subtitle
  );
  expect(subtitles.every((s) => s?.startsWith("dice"))).toBe(true);
  expect(new Set(subtitles).size).toBe(3);
});

// The keyboard path to Reload: only a view with an open tab has one, and it focuses that tab.
test("an app view with an open tab gets a Reload command that focuses its tab", () => {
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  globalThis.document = testWindow.document as unknown as Document;
  const originalCustomEvent = globalThis.CustomEvent;
  // happy-dom 21 dispatches only its own Event instances; createCustomEvent uses the global.
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;
  try {
    const call = (toolCallId: string) => ({
      type: "tool",
      toolCallId,
      toolName: "dice_show_dice_board",
      args: {},
      status: "completed",
      mcpServer: {
        connection: { key: "dice", transport: "stdio" },
        identity: { name: "dice", version: "1.0.0" },
        source: "connection",
        app: { resourceUri: "ui://dice/board.html" },
      },
    });
    updateRightSidebarLayout("w1", (state) => withAppViewTab(state, "open"));
    const actions = getActions({
      mcpAppsEnabled: true,
      selectedWorkspaceState: {
        messages: [call("open"), call("closed")],
      } as unknown as WorkspaceState,
    });
    expect(actions.some((a) => a.id === CommandIds.navReloadAppView("closed"))).toBe(false);
    const reload = actions.find((a) => a.id === CommandIds.navReloadAppView("open"));
    const focused: unknown[] = [];
    testWindow.addEventListener(CUSTOM_EVENTS.OPEN_MCP_APP_VIEW, (event) =>
      focused.push((event as unknown as CustomEvent).detail)
    );
    void reload?.run();
    expect(focused).toEqual([{ workspaceId: "w1", toolCallId: "open" }]);
  } finally {
    globalThis.CustomEvent = originalCustomEvent;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("a plugin view's palette entry shows its server part and keeps the full key searchable", () => {
  const key = "plugin:0123456789abcdef:tray";
  const actions = getActions({
    mcpAppsEnabled: true,
    selectedWorkspaceState: {
      messages: [
        {
          type: "tool",
          toolCallId: "p",
          toolName: "tray_show",
          args: {},
          status: "completed",
          mcpServer: {
            connection: { key, transport: "stdio" },
            identity: { name: "tray", version: "1.0.0" },
            source: "connection",
            app: { resourceUri: "ui://tray/view.html" },
          },
        },
      ],
    } as unknown as WorkspaceState,
  });
  const entry = actions.find((a) => a.id === CommandIds.navOpenAppView("p"));
  expect(entry?.subtitle).toBe("tray");
  expect(entry?.keywords).toContain(key);
});

test("two plugin installs with one server name keep their instance markers apart", () => {
  const call = (toolCallId: string, key: string) => ({
    type: "tool",
    toolCallId,
    toolName: "tray_show",
    args: {},
    status: "completed",
    mcpServer: {
      connection: { key, transport: "stdio" },
      identity: { name: "tray", version: "1.0.0" },
      source: "connection",
      app: { resourceUri: "ui://tray/view.html" },
    },
  });
  const actions = getActions({
    mcpAppsEnabled: true,
    selectedWorkspaceState: {
      messages: [
        call("i1", "plugin:0123456789abcdef:tray"),
        call("i2", "plugin:fedcba9876543210:tray"),
        call("own", "solo"),
      ],
    } as unknown as WorkspaceState,
  });
  const subtitle = (id: string) =>
    actions.find((a) => a.id === CommandIds.navOpenAppView(id))?.subtitle;
  expect([subtitle("i1"), subtitle("i2"), subtitle("own")]).toEqual([
    "tray (plugin 01234567)",
    "tray (plugin fedcba98)",
    "solo",
  ]);
});

test("an MCP App entry point's palette entry shows its server label and opens it once", async () => {
  const entrypoint = {
    serverName: "plugin:0123456789abcdef:tray",
    serverLabel: "bits-and-bolts · tray",
    toolName: "cad.tray",
    title: "Parts Tray",
    resourceUri: "ui://tray/view",
    type: "global" as const,
    viewKey: "entrypoint:plugin:0123456789abcdef:tray:cad.tray:global",
  };
  const opened: unknown[] = [];
  const actions = getActions({
    mcpAppsEnabled: true,
    mcpAppEntrypoints: [entrypoint],
    api: createTestApiClient({
      mcpApps: {
        openEntrypoint: (input: unknown) => {
          opened.push(input);
          return Promise.resolve({ success: true as const, data: entrypoint });
        },
      },
    }),
  });
  const entry = actions.find((a) => a.id === CommandIds.navOpenAppEntrypoint(entrypoint.viewKey));
  // The label, never the internal plugin key; the key stays searchable.
  expect([entry?.title, entry?.subtitle]).toEqual([
    "Open Plugin View: Parts Tray",
    entrypoint.serverLabel,
  ]);
  expect(entry?.keywords).toContain(entrypoint.serverName);
  // Opening dispatches OPEN_MCP_APP_VIEW on window (the "Open in tab" path).
  const testWindow = new GlobalWindow();
  const originalWindow = globalThis.window;
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.window = testWindow as unknown as Window & typeof globalThis;
  // happy-dom 21 dispatches only its own Event instances; createCustomEvent uses the global.
  globalThis.CustomEvent = testWindow.CustomEvent as unknown as typeof CustomEvent;
  const shown: unknown[] = [];
  testWindow.addEventListener(CUSTOM_EVENTS.OPEN_MCP_APP_VIEW, (event) =>
    shown.push((event as unknown as CustomEvent<{ toolCallId: string }>).detail.toolCallId)
  );
  try {
    await entry?.run();
  } finally {
    globalThis.CustomEvent = originalCustomEvent;
    globalThis.window = originalWindow;
    testWindow.close();
  }
  expect(shown).toEqual([entrypoint.viewKey]);
  expect(opened).toMatchObject([
    { serverName: entrypoint.serverName, toolName: "cad.tray", type: "global" },
  ]);
});

test("a failed entry point open from the palette shows its error in a toast", async () => {
  const entrypoint = {
    serverName: "cad",
    serverLabel: "cad",
    toolName: "cad.tray",
    title: "Parts Tray",
    resourceUri: "ui://tray/view",
    type: "global" as const,
    viewKey: "entrypoint:cad:cad.tray:global",
  };
  const actions = getActions({
    mcpAppsEnabled: true,
    mcpAppEntrypoints: [entrypoint],
    api: createTestApiClient({
      mcpApps: {
        openEntrypoint: () =>
          Promise.resolve({ success: false as const, error: "Too many entry point opens" }),
      },
    }),
  });
  const entry = actions.find((a) => a.id === CommandIds.navOpenAppEntrypoint(entrypoint.viewKey));
  await withTestWindow(async () => {
    const events = collectCommandEvents();
    try {
      await entry?.run();
      expect(events.receivedToasts).toEqual([
        { type: "error", message: "Too many entry point opens" },
      ]);
    } finally {
      events.dispose();
    }
  });
});

test("an entry point picked from the palette while disconnected says so in a toast", async () => {
  const entrypoint = {
    serverName: "cad",
    serverLabel: "cad",
    toolName: "cad.tray",
    title: "Parts Tray",
    resourceUri: "ui://tray/view",
    type: "global" as const,
    viewKey: "entrypoint:cad:cad.tray:global",
  };
  const actions = getActions({
    mcpAppsEnabled: true,
    mcpAppEntrypoints: [entrypoint],
    api: null,
  });
  const entry = actions.find((a) => a.id === CommandIds.navOpenAppEntrypoint(entrypoint.viewKey));
  await withTestWindow(async () => {
    const events = collectCommandEvents();
    try {
      await entry?.run();
      expect(events.receivedToasts).toEqual([
        { type: "error", message: MCP_APP_ENTRYPOINT_NOT_CONNECTED },
      ]);
    } finally {
      events.dispose();
    }
  });
});

// An open entry point's tab only gets focus from Open while its record is current, so a failed
// load needs Reload from the keyboard too.
test("an entry point with an open tab gets a Reload command that focuses its tab", async () => {
  const entrypoint = (toolName: string) => ({
    serverName: "cad",
    serverLabel: "cad",
    toolName,
    title: toolName,
    resourceUri: "ui://cad/view",
    type: "global" as const,
    viewKey: `entrypoint:cad:${toolName}:global`,
  });
  const [open, closed] = [entrypoint("cad.open"), entrypoint("cad.closed")];
  await withTestWindow(() => {
    updateRightSidebarLayout("w1", (state) => withAppViewTab(state, open.viewKey));
    const actions = getActions({ mcpAppsEnabled: true, mcpAppEntrypoints: [open, closed] });
    expect(actions.some((a) => a.id === CommandIds.navReloadAppView(closed.viewKey))).toBe(false);
    const reload = actions.find((a) => a.id === CommandIds.navReloadAppView(open.viewKey));
    const focused: unknown[] = [];
    const onFocus = (event: Event) => focused.push((event as CustomEvent).detail);
    window.addEventListener(CUSTOM_EVENTS.OPEN_MCP_APP_VIEW, onFocus);
    try {
      void reload?.run();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_MCP_APP_VIEW, onFocus);
    }
    expect(focused).toEqual([{ workspaceId: "w1", toolCallId: open.viewKey }]);
  });
});

test("a tool's global and thread entry points get palette commands that read differently", () => {
  const entrypoint = (type: "global" | "thread") => ({
    serverName: "cad",
    serverLabel: "cad",
    toolName: "cad.board",
    title: "Board",
    resourceUri: "ui://cad/board",
    type,
    viewKey: `entrypoint:cad:cad.board:${type}`,
  });
  const entrypoints = [entrypoint("global"), entrypoint("thread")];
  const actions = getActions({ mcpAppsEnabled: true, mcpAppEntrypoints: entrypoints });
  const shown = entrypoints.map((e) => {
    const action = actions.find((a) => a.id === CommandIds.navOpenAppEntrypoint(e.viewKey));
    return [action?.title, action?.subtitle].join(" ");
  });
  expect(shown[0]).not.toBe(shown[1]);
});

test("entry point commands follow the MCP Apps experiment, not Artifacts (#6760)", () => {
  const entrypoint = {
    serverName: "cad",
    serverLabel: "cad",
    toolName: "cad.board",
    title: "Board",
    resourceUri: "ui://cad/board",
    type: "global" as const,
    viewKey: "entrypoint:cad:cad.board:global",
  };
  const has = (flags: { artifactsEnabled: boolean; mcpAppsEnabled: boolean }) =>
    getActions({ ...flags, mcpAppEntrypoints: [entrypoint] }).some(
      (a) => a.id === CommandIds.navOpenAppEntrypoint(entrypoint.viewKey)
    );
  expect(has({ artifactsEnabled: true, mcpAppsEnabled: false })).toBe(false);
  expect(has({ artifactsEnabled: false, mcpAppsEnabled: true })).toBe(true);
});

describe("Revoke MCP App View Domains…", () => {
  const stored = [
    { projectPath: "/repo/a", serverName: "charts", origins: ["https://api.example.com"] },
  ];
  // Shown whatever the experiments: Settings lists stored approvals either way.
  const revokeAction = (api: APIClient, artifactsEnabled = false) =>
    getActions({ api, artifactsEnabled }).find(
      (action) => action.id === CommandIds.mcpAppsRevokeViewDomains()
    );

  test("lists the stored approvals and revokes the picked one", async () => {
    const revoked: unknown[] = [];
    const api = createTestApiClient({
      mcpApps: {
        listViewDomains: () => Promise.resolve(stored),
        revokeViewDomains: (input: { projectPath: string; serverName: string }) => {
          revoked.push(input);
          return Promise.resolve({ revision: 1 });
        },
      },
    });
    expect(revokeAction(api, true)?.title).toBe("Revoke MCP App View Domains…");
    const action = revokeAction(api);
    const field = action?.prompt?.fields[0];
    if (field?.type !== "select" || !action?.prompt) throw new Error("Expected an approval picker");
    const options = await field.getOptions({});
    expect(options).toHaveLength(1);
    expect(options[0].label).toContain("charts");
    expect(options[0].label).toContain("api.example.com");
    await withTestWindow(async () => {
      const events = collectCommandEvents();
      try {
        await action.prompt!.onSubmit({ approval: options[0].id });
        expect(events.receivedToasts.map((toast) => toast.type)).toEqual(["success"]);
      } finally {
        events.dispose();
      }
    });
    expect(revoked).toEqual([{ projectPath: "/repo/a", serverName: "charts" }]);
  });

  test("a failed list rejects for the palette, and a failed revoke shows a toast", async () => {
    const api = createTestApiClient({
      mcpApps: {
        listViewDomains: () => Promise.reject(new Error("backend busy")),
        revokeViewDomains: () => Promise.reject(new Error("config write failed")),
      },
    });
    const action = revokeAction(api);
    const field = action?.prompt?.fields[0];
    if (field?.type !== "select" || !action?.prompt) throw new Error("Expected an approval picker");
    await withTestWindow(async () => {
      const events = collectCommandEvents();
      try {
        // The open palette shows a rejected list (CommandPalette): a toast would sit under it.
        let listError: unknown;
        try {
          await field.getOptions({});
        } catch (error) {
          listError = error;
        }
        expect(String(listError)).toContain("backend busy");
        await action.prompt!.onSubmit({ approval: JSON.stringify(["/repo/a", "charts"]) });
        const messages = events.receivedToasts.map((toast) => toast.message);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain("config write failed");
      } finally {
        events.dispose();
      }
    });
  });
});
