// Keep this first: tests/ui/dom installs a baseline DOM on import, and GeneralSection reads
// `window` (browser vs Electron mode) when its module evaluates below.
import { installDom } from "../../../../../tests/ui/dom";
import React from "react";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ThemeProvider } from "@/browser/contexts/ThemeContext";
import { APIContext, APIProvider } from "@/browser/contexts/API";
import { createConnectionHarness, GAP_MODES } from "@/browser/contexts/connection.testHarness";
import {
  createTestApiClient,
  createTestConfig,
  resetTestExperiments,
  type TestClientConfig,
} from "@/browser/testUtils";
import { flushUserPreferences, getAppConfigStore } from "@/browser/stores/AppConfigStore";
import { applyMergePatch } from "@/common/utils/applyMergePatch";
import { useExperiment } from "@/browser/hooks/useExperiments";
import * as RealSelectPrimitiveModule from "@/browser/components/SelectPrimitive/SelectPrimitive";
import * as RealTelemetryModule from "@/browser/hooks/useTelemetry";
import { GeneralSection } from "./GeneralSection";
import { TerminalEditorSection } from "./TerminalEditorSection";
import { CompactionStrategySetting } from "./CompactionStrategySetting";
import { KeepScreenAwakeSetting } from "./KeepScreenAwakeSetting";
import { ArchiveBehaviorSettings } from "./ArchiveBehaviorSettings";
import { DefaultProjectDirSetting } from "./DefaultProjectDirSetting";
import { UsageTelemetrySetting } from "./UsageTelemetrySetting";
import { EXPERIMENT_IDS, type ExperimentId } from "@/common/constants/experiments";
import { restoreModulesAfterSuite } from "../../../../../tests/ui/moduleMocks";
import {
  DEFAULT_TERMINAL_BADGE_CONFIG,
  DEFAULT_TERMINAL_FONT_CONFIG,
} from "@/common/constants/storage";
import {
  DEFAULT_CODER_ARCHIVE_BEHAVIOR,
  type CoderWorkspaceArchiveBehavior,
} from "@/common/config/coderArchiveBehavior";
import {
  DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
  type WorktreeArchiveBehavior,
} from "@/common/config/worktreeArchiveBehavior";

type MockConfig = TestClientConfig;

/**
 * Everything General used to render. The settings split moved these into the sections they
 * belong to (Terminal & editor, Agents, Runtimes); these behavior tests still cover all of them.
 */
function FormerGeneralSettings() {
  return (
    <>
      <GeneralSection />
      <TerminalEditorSection />
      <CompactionStrategySetting />
      <KeepScreenAwakeSetting />
      <ArchiveBehaviorSettings />
      <DefaultProjectDirSetting />
      <UsageTelemetrySetting />
    </>
  );
}

type ExperimentOverrides = Partial<Record<ExperimentId, boolean>>;

interface MockAPIClient {
  experiments: {
    set: (input: { experimentId: ExperimentId; enabled?: boolean | null }) => Promise<void>;
  };
  config: {
    getConfig: () => Promise<MockConfig>;
    updateCoderPrefs: (input: {
      coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
      worktreeArchiveBehavior: WorktreeArchiveBehavior;
    }) => Promise<void>;
    updateChatTranscriptFullWidth: (input: { enabled: boolean }) => Promise<void>;
    updateLlmDebugLogs: (input: { enabled: boolean }) => Promise<void>;
    updateKeepScreenAwake: (input: { enabled: boolean }) => Promise<void>;
    updateUserPreferences: (input: { patches: unknown[] }) => Promise<void>;
    onConfigChanged: (
      input?: unknown,
      options?: { signal?: AbortSignal }
    ) => Promise<AsyncIterableIterator<void>>;
    updateTelemetryEnabled: (input: { enabled: boolean }) => Promise<void>;
  };
  server: {
    getSshHost: () => Promise<string | null>;
    setSshHost: (input: { sshHost: string | null }) => Promise<void>;
  };
  projects: {
    getDefaultProjectDir: () => Promise<string>;
    setDefaultProjectDir: (input: { path: string }) => Promise<void>;
  };
}

// null models the browser-mode outage APIProvider keeps settings mounted through.
let mockApi: MockAPIClient | null;
const experimentOverriddenMock = mock<(experimentId: string, enabled: boolean) => void>(
  () => undefined
);

const mockSelectPrimitive = (() => {
  const SelectContext = React.createContext<{
    value?: string;
    disabled?: boolean;
    open: boolean;
    options: Map<string, React.ReactNode>;
    onValueChange?: (value: string) => void;
    setOpen: (open: boolean) => void;
  } | null>(null);

  function collectOptions(children: React.ReactNode, options = new Map<string, React.ReactNode>()) {
    React.Children.forEach(children, (child) => {
      if (!React.isValidElement<{ value?: string; children?: React.ReactNode }>(child)) {
        return;
      }

      if (typeof child.props.value === "string") {
        options.set(child.props.value, child.props.children);
      }

      if (child.props.children) {
        collectOptions(child.props.children, options);
      }
    });

    return options;
  }

  function Select(props: {
    value?: string;
    disabled?: boolean;
    onValueChange?: (value: string) => void;
    children: React.ReactNode;
  }) {
    const [open, setOpen] = React.useState(false);
    const options = React.useMemo(() => collectOptions(props.children), [props.children]);
    return (
      <SelectContext.Provider
        value={{
          value: props.value,
          disabled: props.disabled,
          open,
          options,
          onValueChange: props.onValueChange,
          setOpen,
        }}
      >
        {props.children}
      </SelectContext.Provider>
    );
  }

  const SelectTrigger = React.forwardRef<
    HTMLButtonElement,
    React.ComponentPropsWithoutRef<"button">
  >((props, ref) => {
    const context = React.useContext(SelectContext);
    return (
      <button
        {...props}
        ref={ref}
        type="button"
        role="combobox"
        disabled={context?.disabled}
        aria-expanded={context?.open ?? false}
        onPointerDown={(event) => {
          props.onPointerDown?.(event);
          if (!context?.disabled) {
            context?.setOpen(true);
          }
        }}
      >
        {props.children}
      </button>
    );
  });
  SelectTrigger.displayName = "MockSelectTrigger";

  function SelectValue() {
    const context = React.useContext(SelectContext);
    return <span>{context?.options.get(context?.value ?? "") ?? context?.value ?? ""}</span>;
  }

  function SelectContent(props: { children: React.ReactNode }) {
    const context = React.useContext(SelectContext);
    return context?.open ? <div>{props.children}</div> : null;
  }

  function SelectItem(props: { value: string; children: React.ReactNode }) {
    const context = React.useContext(SelectContext);
    return (
      <button
        type="button"
        onClick={() => {
          context?.onValueChange?.(props.value);
          context?.setOpen(false);
        }}
      >
        {props.children}
      </button>
    );
  }

  return {
    Select,
    SelectTrigger,
    SelectValue,
    SelectContent,
    SelectItem,
  };
})();

// Snapshot the real exports before mocking so later suites get them back after this file.
restoreModulesAfterSuite([
  ["@/browser/components/SelectPrimitive/SelectPrimitive", { ...RealSelectPrimitiveModule }],
  ["@/browser/hooks/useTelemetry", { ...RealTelemetryModule }],
]);
void mock.module("@/browser/components/SelectPrimitive/SelectPrimitive", () => mockSelectPrimitive);
void mock.module("@/browser/hooks/useTelemetry", () => ({
  useTelemetry: () => ({ experimentOverridden: experimentOverriddenMock }),
}));

function TestProviders(props: { children: React.ReactNode }) {
  return (
    <APIProvider client={createTestApiClient(mockApi ?? {})}>
      <ThemeProvider forcedTheme="dark">{props.children}</ThemeProvider>
    </APIProvider>
  );
}

interface RenderGeneralSectionOptions {
  coderWorkspaceArchiveBehavior?: CoderWorkspaceArchiveBehavior;
  worktreeArchiveBehavior?: WorktreeArchiveBehavior;
  chatTranscriptFullWidth?: boolean;
  keepScreenAwake?: boolean;
  /** Render as the Electron app (window.api set by the preload) instead of browser mode. */
  desktop?: boolean;
  backendOverrides?: ExperimentOverrides;
  children?: React.ReactNode;
  telemetryEnabled?: boolean;
  telemetryDisabledByEnv?: boolean;
}

interface MockAPISetup {
  api: MockAPIClient;
  backendOverrides: ExperimentOverrides;
  setMock: ReturnType<typeof mock<MockAPIClient["experiments"]["set"]>>;
  getConfigMock: ReturnType<typeof mock<() => Promise<MockConfig>>>;
  updateCoderPrefsMock: ReturnType<
    typeof mock<
      (input: {
        coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
        worktreeArchiveBehavior: WorktreeArchiveBehavior;
      }) => Promise<void>
    >
  >;
  updateChatTranscriptFullWidthMock: ReturnType<
    typeof mock<(input: { enabled: boolean }) => Promise<void>>
  >;
  updateKeepScreenAwakeMock: ReturnType<
    typeof mock<(input: { enabled: boolean }) => Promise<void>>
  >;
  getSshHostMock: ReturnType<typeof mock<() => Promise<string | null>>>;
  setSshHostMock: ReturnType<typeof mock<(input: { sshHost: string | null }) => Promise<void>>>;
  /** Mutable backing config, so tests can simulate edits made outside this section. */
  config: MockConfig;
  /** Notifies every live `config.onConfigChanged` subscriber, like the backend does. */
  emitConfigChanged: () => void;
  updateTelemetryEnabledMock: ReturnType<
    typeof mock<(input: { enabled: boolean }) => Promise<void>>
  >;
}

function createMockAPI(
  configOverrides: Partial<MockConfig> = {},
  experimentOverrides: ExperimentOverrides = {}
): MockAPISetup {
  const backendOverrides = { ...experimentOverrides };
  const setMock = mock(
    ({ experimentId, enabled }: { experimentId: ExperimentId; enabled?: boolean | null }) => {
      // Like the backend, a null/omitted value clears the override.
      if (enabled == null) {
        delete backendOverrides[experimentId];
      } else {
        backendOverrides[experimentId] = enabled;
      }
      emitConfigChanged();
      return Promise.resolve();
    }
  );
  const config: MockConfig = createTestConfig(configOverrides);

  const getConfigMock = mock(() =>
    Promise.resolve({ ...config, experiments: { ...backendOverrides } })
  );
  const updateCoderPrefsMock = mock(
    (input: {
      coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
      worktreeArchiveBehavior: WorktreeArchiveBehavior;
    }) => {
      config.coderWorkspaceArchiveBehavior = input.coderWorkspaceArchiveBehavior;
      config.worktreeArchiveBehavior = input.worktreeArchiveBehavior;

      return Promise.resolve();
    }
  );

  const updateChatTranscriptFullWidthMock = mock(({ enabled }: { enabled: boolean }) => {
    config.chatTranscriptFullWidth = enabled;

    return Promise.resolve();
  });

  const updateKeepScreenAwakeMock = mock(({ enabled }: { enabled: boolean }) => {
    config.keepScreenAwake = enabled;

    return Promise.resolve();
  });

  const updateTelemetryEnabledMock = mock(({ enabled }: { enabled: boolean }) => {
    config.telemetryEnabled = enabled;

    return Promise.resolve();
  });

  const getSshHostMock = mock(() => Promise.resolve<string | null>(null));
  const setSshHostMock = mock((_input: { sshHost: string | null }) => Promise.resolve());

  // Minimal stand-in for the backend's config-change event stream: each subscriber
  // counts its own pending notifications.
  const configChangeNotifiers = new Set<() => void>();
  const emitConfigChanged = () => {
    for (const notify of Array.from(configChangeNotifiers)) notify();
  };
  const onConfigChanged = (_input?: unknown, options?: { signal?: AbortSignal }) => {
    let pending = 0;
    let wake: (() => void) | null = null;
    const notify = () => {
      pending += 1;
      wake?.();
    };
    configChangeNotifiers.add(notify);
    const done = () => {
      configChangeNotifiers.delete(notify);
      wake?.();
    };
    options?.signal?.addEventListener("abort", done, { once: true });
    // The real procedure resolves to an async-iterable iterator; GeneralSection drives it with next().
    const iterator: AsyncIterableIterator<void> = {
      [Symbol.asyncIterator]: () => iterator,
      next: async () => {
        while (pending === 0 && !options?.signal?.aborted) {
          await new Promise<void>((resolve) => (wake = resolve));
          wake = null;
        }
        if (options?.signal?.aborted) return { done: true, value: undefined };
        pending -= 1;
        return { done: false, value: undefined };
      },
      return: () => {
        done();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    return Promise.resolve(iterator);
  };

  return {
    api: {
      experiments: { set: setMock },
      config: {
        getConfig: getConfigMock,
        updateCoderPrefs: updateCoderPrefsMock,
        updateChatTranscriptFullWidth: updateChatTranscriptFullWidthMock,
        updateLlmDebugLogs: mock(({ enabled }: { enabled: boolean }) => {
          config.llmDebugLogs = enabled;

          return Promise.resolve();
        }),
        updateKeepScreenAwake: updateKeepScreenAwakeMock,
        updateUserPreferences: ({ patches }: { patches: unknown[] }) => {
          for (const patch of patches) {
            config.userPreferences = applyMergePatch(
              config.userPreferences,
              patch
            ) as MockConfig["userPreferences"];
          }
          return Promise.resolve();
        },
        onConfigChanged,
        updateTelemetryEnabled: updateTelemetryEnabledMock,
      },
      server: {
        getSshHost: getSshHostMock,
        setSshHost: setSshHostMock,
      },
      projects: {
        getDefaultProjectDir: mock(() => Promise.resolve("")),
        setDefaultProjectDir: mock((_input: { path: string }) => Promise.resolve()),
      },
    },
    backendOverrides,
    setMock,
    getConfigMock,
    updateCoderPrefsMock,
    updateChatTranscriptFullWidthMock,
    updateKeepScreenAwakeMock,
    getSshHostMock,
    setSshHostMock,
    config,
    emitConfigChanged,
    updateTelemetryEnabledMock,
  };
}

describe("GeneralSection", () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    cleanupDom = installDom();
    experimentOverriddenMock.mockClear();
  });

  afterEach(() => {
    getAppConfigStore().setClient(null);
    resetTestExperiments();
    cleanup();
    mock.restore();
    cleanupDom?.();
    cleanupDom = null;
  });

  function renderGeneralSection(options: RenderGeneralSectionOptions = {}) {
    const setup = createMockAPI(
      {
        chatTranscriptFullWidth: options.chatTranscriptFullWidth,
        keepScreenAwake: options.keepScreenAwake,
        coderWorkspaceArchiveBehavior: options.coderWorkspaceArchiveBehavior,
        worktreeArchiveBehavior: options.worktreeArchiveBehavior,
        ...(options.telemetryEnabled !== undefined
          ? { telemetryEnabled: options.telemetryEnabled }
          : {}),
        ...(options.telemetryDisabledByEnv !== undefined
          ? { telemetryDisabledByEnv: options.telemetryDisabledByEnv }
          : {}),
      },
      options.backendOverrides
    );
    mockApi = setup.api;
    getAppConfigStore().setClient(createTestApiClient(mockApi));
    if (options.desktop) window.api = { platform: "linux", versions: {} };

    const view = render(
      <TestProviders>
        <FormerGeneralSettings />
        {options.children}
      </TestProviders>
    );

    return { ...setup, view };
  }

  function getSelectTrigger(view: ReturnType<typeof render>, label: string): HTMLElement {
    const labelElement = view.getByText(label);
    let container: HTMLElement | null = labelElement.parentElement;

    while (container && !container.querySelector('[role="combobox"]')) {
      container = container.parentElement;
    }

    const trigger = container?.querySelector('[role="combobox"]');
    if (!(trigger instanceof window.HTMLElement)) {
      throw new Error(`Could not find select trigger for ${label}`);
    }
    return trigger;
  }

  async function clickSelectOption(
    view: ReturnType<typeof render>,
    label: string,
    optionText: string
  ): Promise<HTMLElement> {
    const trigger = getSelectTrigger(view, label);
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const portalRoot = view.baseElement.ownerDocument.body;
    const option = await waitFor(() => {
      const button = within(portalRoot)
        .getAllByText(optionText)
        .find(
          (element): element is HTMLButtonElement => element instanceof window.HTMLButtonElement
        );
      if (!button) {
        throw new Error(`Could not find select option ${optionText}`);
      }
      return button;
    });
    fireEvent.click(option);
    return trigger;
  }

  async function chooseSelectOption(
    view: ReturnType<typeof render>,
    label: string,
    optionText: string
  ): Promise<void> {
    const trigger = await clickSelectOption(view, label, optionText);
    await waitFor(() => {
      expect(trigger.textContent).toContain(optionText);
    });
  }

  const legacyStrategies = [
    { continuous: false, budget: false, label: "Summarize" },
    { continuous: true, budget: false, label: "Continuous" },
    { continuous: false, budget: true, label: "Token Budget" },
    { continuous: true, budget: true, label: "Continuous" },
  ];

  /**
   * Settle the mount-time config and SSH host reads inside act. The mocks resolve at once, but
   * the commits they trigger land outside act, so polling for them with waitFor raced its 1 s
   * wall-clock budget on loaded CI runners (#4463). Awaiting the reads themselves inside act
   * flushes those commits before returning, with no wall-clock budget.
   */
  async function settleMountLoads(setup: MockAPISetup) {
    const reads = [...setup.getConfigMock.mock.results, ...setup.getSshHostMock.mock.results];
    expect(reads.length).toBeGreaterThan(0);
    await act(async () => {
      await Promise.all(reads.map((result) => result.value));
    });
  }

  async function hydrateExperiments() {
    await act(async () => {
      await waitFor(() => expect(getAppConfigStore().getSnapshot()?.experiments).toBeDefined());
    });
  }

  test.each(legacyStrategies)(
    "displays continuous=$continuous budget=$budget without normalizing on mount",
    async ({ continuous, budget, label }) => {
      const overrides = {
        [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: continuous,
        [EXPERIMENT_IDS.TOKEN_BUDGET]: budget,
        [EXPERIMENT_IDS.MEMORY]: true,
      };
      const setup = renderGeneralSection({ backendOverrides: overrides });
      await hydrateExperiments();
      expect(setup.view.getByRole("combobox", { name: "Compaction strategy" }).textContent).toBe(
        label
      );
      expect(setup.backendOverrides).toEqual(overrides);
      expect(experimentOverriddenMock).not.toHaveBeenCalled();
      expect(setup.setMock).not.toHaveBeenCalled();
      // Hydration must not recreate client-held copies.
      expect(
        Object.keys(window.localStorage).filter((key) => key.startsWith("experiment:"))
      ).toEqual([]);
    }
  );

  test("defaults to Summarize without persisting an implicit choice", async () => {
    const setup = renderGeneralSection();
    await hydrateExperiments();
    expect(setup.view.getByRole("combobox", { name: "Compaction strategy" }).textContent).toBe(
      "Summarize"
    );
    expect(setup.setMock).not.toHaveBeenCalled();
    expect(setup.backendOverrides).toEqual({});
  });

  for (const initial of legacyStrategies) {
    test.each(legacyStrategies.slice(0, 3).filter((next) => next.label !== initial.label))(
      `selecting $label from continuous=${initial.continuous} budget=${initial.budget} persists both flags only`,
      async ({ continuous, budget, label }) => {
        const unrelated = {
          [EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING]: true,
          [EXPERIMENT_IDS.RLM]: true,
          [EXPERIMENT_IDS.MEMORY]: true,
        };
        const setup = renderGeneralSection({
          backendOverrides: {
            ...unrelated,
            [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: initial.continuous,
            [EXPERIMENT_IDS.TOKEN_BUDGET]: initial.budget,
          },
        });
        await hydrateExperiments();
        await chooseSelectOption(setup.view, "Compaction strategy", label);
        await waitFor(() =>
          expect(setup.backendOverrides).toEqual({
            ...unrelated,
            [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: continuous,
            [EXPERIMENT_IDS.TOKEN_BUDGET]: budget,
          })
        );
        expect(setup.setMock).toHaveBeenCalledTimes(2);
        expect(experimentOverriddenMock).toHaveBeenCalledTimes(2);
        expect(experimentOverriddenMock).toHaveBeenCalledWith(
          EXPERIMENT_IDS.CONTINUOUS_COMPACTION,
          continuous
        );
        expect(experimentOverriddenMock).toHaveBeenCalledWith(EXPERIMENT_IDS.TOKEN_BUDGET, budget);
        expect(Boolean(setup.view.queryByRole("status"))).toBe(label === "Token Budget");
      }
    );
  }

  test("rapid strategy choices on a slow backend persist the last choice", async () => {
    const setup = renderGeneralSection({ backendOverrides: { [EXPERIMENT_IDS.MEMORY]: true } });
    await hydrateExperiments();
    const pending: Array<() => void> = [];
    setup.setMock.mockImplementation(({ experimentId, enabled }) => {
      setup.backendOverrides[experimentId] = enabled === true;
      setup.emitConfigChanged();
      return new Promise<void>((resolve) => pending.push(resolve));
    });

    await clickSelectOption(setup.view, "Compaction strategy", "Continuous");
    await clickSelectOption(setup.view, "Compaction strategy", "Token Budget");
    while (setup.setMock.mock.calls.length < 4 || pending.length > 0) {
      await waitFor(() => expect(pending.length).toBeGreaterThan(0));
      act(() => pending.shift()?.());
    }

    expect(setup.backendOverrides).toEqual({
      [EXPERIMENT_IDS.MEMORY]: true,
      [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: false,
      [EXPERIMENT_IDS.TOKEN_BUDGET]: true,
    });
  });

  test("keeps Token Budget selectable and tracks live PTC/RLM conflicts without changing the strategy", async () => {
    function ConflictToggles() {
      const [ptc, setPtc] = useExperiment(EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING);
      const [rlm, setRlm] = useExperiment(EXPERIMENT_IDS.RLM);
      return (
        <>
          <button
            onClick={() => {
              setPtc(!ptc).catch(() => undefined);
            }}
          >
            Toggle PTC fixture
          </button>
          <button
            onClick={() => {
              setRlm(!rlm).catch(() => undefined);
            }}
          >
            Toggle RLM fixture
          </button>
        </>
      );
    }
    const setup = renderGeneralSection({
      children: <ConflictToggles />,
      backendOverrides: { [EXPERIMENT_IDS.MEMORY]: true },
    });
    await hydrateExperiments();
    await chooseSelectOption(setup.view, "Compaction strategy", "Token Budget");
    const trigger = setup.view.getByRole("combobox", { name: "Compaction strategy" });
    expect(setup.view.queryByRole("status")).toBeNull();
    // Toggles show the backend value from the next config snapshot, so each step waits for it.
    const toggle = async (id: ExperimentId, enabled: boolean, warns: boolean) => {
      const name = id === EXPERIMENT_IDS.RLM ? "Toggle RLM fixture" : "Toggle PTC fixture";
      fireEvent.click(setup.view.getByRole("button", { name }));
      await waitFor(() => {
        expect(getAppConfigStore().getSnapshot()?.experiments?.[id]).toBe(enabled);
        expect(Boolean(setup.view.queryByRole("status"))).toBe(warns);
      });
    };
    await toggle(EXPERIMENT_IDS.RLM, true, false);
    await toggle(EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING, true, true);
    expect(trigger.getAttribute("aria-describedby")).toBe(setup.view.getByRole("status").id);
    await toggle(EXPERIMENT_IDS.RLM, false, false);
    await toggle(EXPERIMENT_IDS.RLM, true, true);
    await toggle(EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING, false, false);
    expect(trigger.textContent).toBe("Token Budget");
    await waitFor(() =>
      expect(setup.backendOverrides).toEqual({
        [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: false,
        [EXPERIMENT_IDS.TOKEN_BUDGET]: true,
        [EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING]: false,
        [EXPERIMENT_IDS.RLM]: true,
        [EXPERIMENT_IDS.MEMORY]: true,
      })
    );
  });

  test("hides Token Budget without Agent Memory and keeps the saved preference", async () => {
    const setup = renderGeneralSection({
      backendOverrides: { [EXPERIMENT_IDS.TOKEN_BUDGET]: true },
    });
    await hydrateExperiments();
    const trigger = setup.view.getByRole("combobox", { name: "Compaction strategy" });
    expect(trigger.textContent).toBe("Summarize");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const portalRoot = setup.view.baseElement.ownerDocument.body;
    await waitFor(() =>
      expect(within(portalRoot).getAllByText("Continuous").length).toBeGreaterThan(0)
    );
    expect(within(portalRoot).queryAllByText("Token Budget")).toHaveLength(0);
    expect(setup.backendOverrides).toEqual({ [EXPERIMENT_IDS.TOKEN_BUDGET]: true });
    expect(setup.setMock).not.toHaveBeenCalled();
  });

  test("offers re-attaching invoked skills only under Token Budget, off by default, and saves it", async () => {
    const setup = renderGeneralSection({ backendOverrides: { [EXPERIMENT_IDS.MEMORY]: true } });
    await hydrateExperiments();
    const name = "Toggle re-attaching invoked skills after a rollover";
    expect(setup.view.queryByRole("switch", { name })).toBeNull();

    await chooseSelectOption(setup.view, "Compaction strategy", "Token Budget");
    const toggle = await waitFor(() => setup.view.getByRole("switch", { name }));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await act(() => flushUserPreferences());
    expect(setup.config.userPreferences?.ai?.tokenBudgetCarrySkills).toBe(true);
    await waitFor(() =>
      expect(setup.view.getByRole("switch", { name }).getAttribute("aria-checked")).toBe("true")
    );

    await chooseSelectOption(setup.view, "Compaction strategy", "Continuous");
    await waitFor(() => expect(setup.view.queryByRole("switch", { name })).toBeNull());
  });

  test("persists flat chat list mode from the Sidebar group", async () => {
    const setup = renderGeneralSection();
    const sidebarHeading = setup.view.getByRole("heading", { name: "Sidebar" });
    const sidebarGroup = sidebarHeading.closest("section");
    expect(sidebarGroup).not.toBeNull();
    const toggle = within(sidebarGroup!).getByLabelText("Toggle flat chat list");

    fireEvent.click(toggle);

    await act(() => flushUserPreferences());
    expect(setup.config.userPreferences?.ui?.sidebarFlatMode).toBe(true);
  });

  test("persists the collapsed bash summaries display mode", async () => {
    const setup = renderGeneralSection();
    const view = setup.view;

    await waitFor(() => {
      expect(getSelectTrigger(view, "Collapsed bash summaries").textContent).toContain(
        "Intent and command"
      );
    });

    await chooseSelectOption(view, "Collapsed bash summaries", "Intent");

    await flushUserPreferences();
    expect(setup.config.userPreferences?.appearance?.bashCollapsedSummaryMode).toBe("intent");
  });

  test("clearing the terminal font family keeps the field empty and the font size", async () => {
    const setup = renderGeneralSection();
    setup.config.userPreferences = {
      appearance: { terminalFontConfig: { fontFamily: "Menlo", fontSize: 16 } },
    };
    await act(() => getAppConfigStore().refresh());
    const input = setup.view.getByPlaceholderText(DEFAULT_TERMINAL_FONT_CONFIG.fontFamily);
    expect((input as HTMLInputElement).value).toBe("Menlo");

    await userEvent
      .setup({ document: input.ownerDocument })
      .type(input, "{Backspace}".repeat("Menlo".length));
    await act(() => flushUserPreferences());

    expect(setup.config.userPreferences?.appearance?.terminalFontConfig).toEqual({ fontSize: 16 });
    expect((input as HTMLInputElement).value).toBe("");
  });

  // A number field fires on every keystroke: only a positive, in-range value may be saved, so
  // an empty, zero or out-of-range intermediate value keeps the stored one.
  test("terminal number fields save only positive in-range values", async () => {
    const setup = renderGeneralSection();
    await settleMountLoads(setup);
    setup.config.userPreferences = {
      appearance: {
        terminalFontConfig: { fontFamily: "Menlo", fontSize: 16 },
        terminalBadgeConfig: { ...DEFAULT_TERMINAL_BADGE_CONFIG, enabled: true, opacity: 0.5 },
      },
    };
    await act(() => getAppConfigStore().refresh());
    // happy-dom's change event does not reach React's handler for these number fields: call the
    // field's own onChange, as TasksSection.ui.test does for its limit inputs.
    const change = async (label: string, value: string) => {
      const input = setup.view.getByLabelText(label);
      const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps"));
      const props = (propsKey ? (input as unknown as Record<string, unknown>)[propsKey] : null) as {
        onChange?: (event: { target: { value: string } }) => void;
      } | null;
      if (!props?.onChange) throw new Error(`${label} exposes no onChange handler`);
      const onChange = props.onChange;
      act(() => onChange({ target: { value } }));
      await act(() => flushUserPreferences());
    };
    const appearance = () => setup.config.userPreferences?.appearance;

    await change("Terminal Font Size", "0");
    await change("Terminal Font Size", "");
    expect(appearance()?.terminalFontConfig?.fontSize).toBe(16);
    await change("Terminal Font Size", "18");
    expect(appearance()?.terminalFontConfig?.fontSize).toBe(18);

    // Opacity is a percentage: above 100 is rejected, 80 saves as 0.8.
    await change("Terminal Badge Opacity", "150");
    expect(appearance()?.terminalBadgeConfig?.opacity).toBe(0.5);
    await change("Terminal Badge Opacity", "80");
    expect(appearance()?.terminalBadgeConfig?.opacity).toBe(0.8);
  });

  test("loads the SSH host setting in browser mode", async () => {
    // Browser mode means no window.api. It is read at render time, so this holds even when
    // another test file in the same process imported GeneralSection before the DOM existed.
    const setup = renderGeneralSection();
    // The mount effect requests the host synchronously; a missing call means browser mode was
    // not detected, which is a different failure from a slow load.
    expect(setup.getSshHostMock).toHaveBeenCalledTimes(1);

    await settleMountLoads(setup);
    expect(setup.view.getByText("SSH Host")).toBeTruthy();
  });

  test("shows the saved SSH host again when saving an edit fails (#4748)", async () => {
    const setup = renderGeneralSection();
    await settleMountLoads(setup);
    // What the backend still holds after the rejected save.
    setup.getSshHostMock.mockResolvedValue("saved-host");
    setup.setSshHostMock.mockRejectedValueOnce(new Error("config write failed"));
    const label = await setup.view.findByText("SSH Host");
    const input = label.parentElement?.parentElement?.querySelector("input");
    if (!(input instanceof window.HTMLInputElement)) throw new Error("SSH host input not found");

    await userEvent.setup({ document: input.ownerDocument }).type(input, "n");

    // The backend kept the old host, so the field must not keep advertising the unsaved one.
    await waitFor(() => {
      expect(setup.setSshHostMock).toHaveBeenCalledWith({ sshHost: "n" });
      expect(input.value).toBe("saved-host");
    });
  });

  test("loads and persists the full-width chat transcript toggle", async () => {
    const setup = renderGeneralSection({ chatTranscriptFullWidth: true });
    const { updateChatTranscriptFullWidthMock, view } = setup;

    const toggle = view.getByRole("switch", { name: "Toggle full-width chat transcript" });
    await settleMountLoads(setup);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(updateChatTranscriptFullWidthMock).toHaveBeenCalledWith({ enabled: false });
    });
  });

  test("a failed full-width save shows the saved value again", async () => {
    const setup = renderGeneralSection({ chatTranscriptFullWidth: true });
    const toggle = setup.view.getByRole("switch", { name: "Toggle full-width chat transcript" });
    await settleMountLoads(setup);
    setup.updateChatTranscriptFullWidthMock.mockRejectedValueOnce(new Error("config write failed"));

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(setup.updateChatTranscriptFullWidthMock).toHaveBeenCalledWith({ enabled: false })
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  test("the full-width toggle shows the shared config store value", async () => {
    // The transcript reads the store, so the switch must not show a value from its own read.
    const setup = renderGeneralSection({ chatTranscriptFullWidth: true });
    const toggle = setup.view.getByRole("switch", { name: "Toggle full-width chat transcript" });
    await settleMountLoads(setup);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    act(() => getAppConfigStore().updateOptimistically({ chatTranscriptFullWidth: false }));

    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  test("shows the keep screen awake toggle only in the desktop app", async () => {
    const browser = renderGeneralSection();
    await settleMountLoads(browser);
    expect(browser.view.queryByText("Keep screen awake while agents are working")).toBeNull();
    browser.view.unmount();

    const desktop = renderGeneralSection({ desktop: true });
    await settleMountLoads(desktop);
    expect(desktop.view.getByText("Keep screen awake while agents are working")).toBeTruthy();
  });

  test("loads and persists the keep screen awake toggle", async () => {
    const setup = renderGeneralSection({ desktop: true, keepScreenAwake: true });
    const { updateKeepScreenAwakeMock, view } = setup;

    const toggle = view.getByRole("switch", {
      name: "Toggle keep screen awake while agents are working",
    });
    await settleMountLoads(setup);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(updateKeepScreenAwakeMock).toHaveBeenCalledWith({ enabled: false });
    });
  });

  test.each([true, false])("reverts a rejected keep-awake save from %s", async (saved) => {
    const { updateKeepScreenAwakeMock, view } = renderGeneralSection({
      desktop: true,
      keepScreenAwake: saved,
    });
    const toggle = view.getByRole("switch", {
      name: "Toggle keep screen awake while agents are working",
    });
    await act(() => Promise.resolve());
    expect(toggle.getAttribute("aria-checked")).toBe(String(saved));
    updateKeepScreenAwakeMock.mockRejectedValueOnce(new Error("config write failed"));

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe(String(!saved));
    await waitFor(() => {
      expect(updateKeepScreenAwakeMock).toHaveBeenCalledWith({ enabled: !saved });
      expect(toggle.getAttribute("aria-checked")).toBe(String(saved));
    });
  });

  test.each([true, false])(
    "rolls rapid keep-awake toggles back to the confirmed value (first save succeeds: %s)",
    async (firstSucceeds) => {
      const { updateKeepScreenAwakeMock, view } = renderGeneralSection({
        desktop: true,
        keepScreenAwake: true,
      });
      const toggle = view.getByRole("switch", {
        name: "Toggle keep screen awake while agents are working",
      });
      await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
      const writes: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
      updateKeepScreenAwakeMock.mockImplementation(
        () => new Promise<void>((resolve, reject) => writes.push({ resolve, reject }))
      );

      fireEvent.click(toggle);
      await waitFor(() => expect(writes).toHaveLength(1));
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(writes).toHaveLength(1);

      act(() => {
        if (firstSucceeds) writes[0].resolve();
        else writes[0].reject(new Error("first save failed"));
      });
      await waitFor(() => expect(writes).toHaveLength(2));
      // A stale failure must not replace the newer selection, even before its write starts.
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      act(() => writes[1].reject(new Error("second save failed")));
      await waitFor(() => expect(writes).toHaveLength(3));
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      act(() => writes[2].reject(new Error("last save failed")));
      await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe(String(!firstSucceeds)));
    }
  );

  test("follows keep-awake changes made outside the mounted section", async () => {
    // e.g. the "Toggle Keep Screen Awake" palette command runs while Settings is open.
    const { config, emitConfigChanged, view } = renderGeneralSection({
      desktop: true,
      keepScreenAwake: false,
    });
    const toggle = view.getByRole("switch", {
      name: "Toggle keep screen awake while agents are working",
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));

    config.keepScreenAwake = true;
    act(() => emitConfigChanged());
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));

    config.keepScreenAwake = false;
    act(() => emitConfigChanged());
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  test("an external config change does not override an in-flight keep-awake save", async () => {
    const { config, emitConfigChanged, updateKeepScreenAwakeMock, view } = renderGeneralSection({
      desktop: true,
      keepScreenAwake: false,
    });
    const toggle = view.getByRole("switch", {
      name: "Toggle keep screen awake while agents are working",
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    let finishWrite: (() => void) | null = null;
    updateKeepScreenAwakeMock.mockImplementation(({ enabled }) => {
      return new Promise<void>((resolve) => {
        finishWrite = () => {
          config.keepScreenAwake = enabled;
          resolve();
        };
      });
    });

    fireEvent.click(toggle);
    await waitFor(() => expect(finishWrite).not.toBeNull());
    // An unrelated config edit lands while our write is still pending (disk still says false).
    act(() => emitConfigChanged());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    act(() => finishWrite?.());
    act(() => emitConfigChanged());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  test("replays an external keep-awake change that landed during a local save", async () => {
    const { config, emitConfigChanged, updateKeepScreenAwakeMock, view } = renderGeneralSection({
      desktop: true,
      keepScreenAwake: false,
    });
    const toggle = view.getByRole("switch", {
      name: "Toggle keep screen awake while agents are working",
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    let resolveWrite: (() => void) | null = null;
    updateKeepScreenAwakeMock.mockImplementation(({ enabled }) => {
      // The backend applies our write right away, but its response is still in flight.
      config.keepScreenAwake = enabled;
      return new Promise<void>((resolve) => (resolveWrite = resolve));
    });

    fireEvent.click(toggle);
    await waitFor(() => expect(resolveWrite).not.toBeNull());
    // The palette command then turns it back off before our response arrives.
    config.keepScreenAwake = false;
    act(() => emitConfigChanged());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    act(() => resolveWrite?.());
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  // A reconnect reloads the config through the new client. The archive controls keep their
  // loaded values, but stay disabled until the reload answers: they are written together, so a
  // change before it would send a stale value for the other one.
  describe.each([...GAP_MODES])("across a reconnect (%s)", (mode) => {
    test("keeps the archive values and locks the controls while the reload is pending", async () => {
      const setup = createMockAPI({ worktreeArchiveBehavior: "delete" });
      mockApi = setup.api;
      getAppConfigStore().setClient(createTestApiClient(mockApi));
      const harness = createConnectionHarness(mode, () => mockApi ?? {});
      const view = render(
        <harness.Wrapper>
          <ThemeProvider forcedTheme="dark">
            <FormerGeneralSettings />
          </ThemeProvider>
        </harness.Wrapper>
      );
      await waitFor(() => {
        const trigger = getSelectTrigger(view, "Worktree archive behavior");
        expect(trigger.textContent).toContain("Delete checkout");
        expect(trigger.hasAttribute("disabled")).toBe(false);
      });

      mockApi = {
        ...setup.api,
        config: { ...setup.api.config, getConfig: () => new Promise(() => undefined) },
      };
      await harness.drop();
      harness.reconnect();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const trigger = getSelectTrigger(view, "Worktree archive behavior");
      expect(trigger.textContent).toContain("Delete checkout");
      expect(trigger.hasAttribute("disabled")).toBe(true);
    });

    // Offline the loaded values stay, but a control that writes to the server must not look
    // usable: its write could not reach the server.
    test("disables the server-backed controls while offline", async () => {
      const setup = createMockAPI({ worktreeArchiveBehavior: "delete" });
      mockApi = setup.api;
      getAppConfigStore().setClient(createTestApiClient(mockApi));
      const harness = createConnectionHarness(mode, () => mockApi ?? {});
      const view = render(
        <harness.Wrapper>
          <ThemeProvider forcedTheme="dark">
            <FormerGeneralSettings />
          </ThemeProvider>
        </harness.Wrapper>
      );
      const debugLogs = view.getByRole("switch", { name: "Toggle API Debug Logs" });
      await waitFor(() => {
        const trigger = getSelectTrigger(view, "Worktree archive behavior");
        expect(trigger.hasAttribute("disabled")).toBe(false);
      });
      expect(debugLogs.hasAttribute("disabled")).toBe(false);

      await harness.drop();
      const trigger = getSelectTrigger(view, "Worktree archive behavior");
      expect(trigger.textContent).toContain("Delete checkout");
      expect(trigger.hasAttribute("disabled")).toBe(true);
      expect(debugLogs.hasAttribute("disabled")).toBe(true);

      harness.reconnect();
      await waitFor(() => expect(debugLogs.hasAttribute("disabled")).toBe(false));
    });
  });

  test("loads the telemetry opt-out and persists re-enabling it", async () => {
    const { updateTelemetryEnabledMock, view } = renderGeneralSection({
      telemetryEnabled: false,
    });

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    // A persisted opt-out must render unchecked (default is enabled).
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(updateTelemetryEnabledMock).toHaveBeenCalledWith({ enabled: true });
    });
  });

  test("renders the telemetry switch hard-disabled when the environment overrides it", async () => {
    const { updateTelemetryEnabledMock, view } = renderGeneralSection({
      telemetryEnabled: true,
      telemetryDisabledByEnv: true,
    });

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    // Env override wins over the config value: switch shows off and cannot be flipped.
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      expect(toggle.hasAttribute("disabled")).toBe(true);
    });
    expect(view.getByText(/Disabled by the environment/i)).toBeTruthy();

    fireEvent.click(toggle);
    expect(updateTelemetryEnabledMock).not.toHaveBeenCalled();
  });

  test("reverts the telemetry switch when persisting the change fails", async () => {
    const { api, updateTelemetryEnabledMock } = createMockAPI({ telemetryEnabled: true });
    api.config.updateTelemetryEnabled = updateTelemetryEnabledMock.mockImplementation(() =>
      Promise.reject(new Error("write failed"))
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });

    fireEvent.click(toggle);

    // A privacy control must not read "off" while the backend still collects:
    // the failed write reloads the backend truth (still enabled).
    await waitFor(() => {
      expect(updateTelemetryEnabledMock).toHaveBeenCalledWith({ enabled: false });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  test("syncs the telemetry switch when another client changes the config", async () => {
    const setup = createMockAPI({ telemetryEnabled: true });
    const { api } = setup;

    // Drivable config-change stream: pushEvent() delivers one notification.
    // Every live subscriber (this section's listeners and the APIProvider's
    // AppConfigStore) gets the notification, like the backend fans it out.
    const pushResolvers = new Set<() => void>();
    const pushEvent = () => {
      const waiting = [...pushResolvers];
      pushResolvers.clear();
      for (const resolve of waiting) resolve();
    };
    api.config.onConfigChanged = (_input?: unknown, _opts?: { signal?: AbortSignal }) => {
      const generator = (async function* () {
        for (;;) {
          await new Promise<void>((resolve) => {
            pushResolvers.add(resolve);
          });
          yield;
        }
      })();
      return Promise.resolve(generator);
    };
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(pushResolvers.size).toBeGreaterThan(0);
    });

    // Another window persists an opt-out; this pane only learns via the stream.
    api.config.getConfig = mock(() =>
      Promise.resolve(createTestConfig({ telemetryEnabled: false }))
    );
    pushEvent();

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
  });

  test("re-syncs telemetry state for changes that land before the subscription connects", async () => {
    const setup = createMockAPI({ telemetryEnabled: true });
    const { api } = setup;

    // Hold the subscription unestablished so a config change can land in the
    // gap between the initial snapshot and the listener coming online.
    // Every subscriber (this section's listeners and the APIProvider's
    // AppConfigStore) is held back and connected together.
    const subscribeResolvers: Array<(iterator: AsyncIterableIterator<void>) => void> = [];
    api.config.onConfigChanged = (_input?: unknown, _opts?: { signal?: AbortSignal }) =>
      new Promise<AsyncIterableIterator<void>>((resolve) => {
        subscribeResolvers.push(resolve);
      });
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(subscribeResolvers.length).toBeGreaterThan(0);
    });

    // Another client opts out while this pane has no listener yet.
    api.config.getConfig = mock(() =>
      Promise.resolve(createTestConfig({ telemetryEnabled: false }))
    );

    // Connecting the subscription must trigger a re-sync — no event is ever
    // pushed for the change that already happened.
    const neverYields = () =>
      (async function* () {
        await new Promise<void>(() => {
          // Never yields; the post-connect refresh is what syncs.
        });
        yield;
      })();
    for (const resolve of subscribeResolvers) resolve(neverYields());

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
  });

  test("replays a config notification that arrived while a local write was in flight", async () => {
    const setup = createMockAPI({ telemetryEnabled: true });
    const { api, updateTelemetryEnabledMock } = setup;

    // Every live subscriber (this section's listeners and the APIProvider's
    // AppConfigStore) gets the notification, like the backend fans it out.
    const pushResolvers = new Set<() => void>();
    const pushEvent = () => {
      const waiting = [...pushResolvers];
      pushResolvers.clear();
      for (const resolve of waiting) resolve();
    };
    api.config.onConfigChanged = (_input?: unknown, _opts?: { signal?: AbortSignal }) => {
      const generator = (async function* () {
        for (;;) {
          await new Promise<void>((resolve) => {
            pushResolvers.add(resolve);
          });
          yield;
        }
      })();
      return Promise.resolve(generator);
    };

    let resolveUpdate: (() => void) | undefined;
    api.config.updateTelemetryEnabled = updateTelemetryEnabledMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(pushResolvers.size).toBeGreaterThan(0);
    });

    // Local opt-out is in flight when another client re-enables telemetry.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(resolveUpdate).toBeDefined();
    });
    api.config.getConfig = mock(() =>
      Promise.resolve(createTestConfig({ telemetryEnabled: true }))
    );
    pushEvent();

    // The notification must not be dropped: once the write settles, the pane
    // reconciles against the shared config (the other client's enable won).
    resolveUpdate?.();
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  test("replays a deferred notification through the replacement API client", async () => {
    const setupA = createMockAPI({ telemetryEnabled: true });
    const apiA = setupA.api;

    // Every live subscriber (this section's listeners and the APIProvider's
    // AppConfigStore) gets the notification, like the backend fans it out.
    const pushResolversA = new Set<() => void>();
    const pushEventA = () => {
      const waiting = [...pushResolversA];
      pushResolversA.clear();
      for (const resolve of waiting) resolve();
    };
    apiA.config.onConfigChanged = (_input?: unknown, _opts?: { signal?: AbortSignal }) => {
      const generator = (async function* () {
        for (;;) {
          await new Promise<void>((resolve) => {
            pushResolversA.add(resolve);
          });
          yield;
        }
      })();
      return Promise.resolve(generator);
    };

    let rejectWriteA: ((error: Error) => void) | undefined;
    apiA.config.updateTelemetryEnabled = setupA.updateTelemetryEnabledMock.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWriteA = reject;
        })
    );
    mockApi = apiA;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(pushResolversA.size).toBeGreaterThan(0);
    });

    // Local opt-out in flight on client A; a change notification arrives and
    // is deferred behind the pending write.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(rejectWriteA).toBeDefined();
    });
    pushEventA();

    // APIProvider replaces the client while the old write is still pending.
    // The replacement's config says telemetry is enabled (the other client's
    // enable won).
    const setupB = createMockAPI({ telemetryEnabled: true });
    mockApi = setupB.api;
    view.rerender(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    // The old write settles AFTER the replacement: the deferred notification
    // must replay through client B, not the disconnected client A.
    rejectWriteA?.(new Error("connection dropped"));

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  test("a failed read after a reconnect drops the previous backend's environment lock", async () => {
    const setupA = createMockAPI({ telemetryEnabled: true, telemetryDisabledByEnv: true });
    mockApi = setupA.api;
    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );
    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(true);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });

    // The replacement backend (restarted without the variable) cannot be read
    // yet, and its change stream has not connected: the switch must not keep
    // reading off while it may be collecting.
    const setupB = createMockAPI({ telemetryEnabled: true });
    setupB.api.config.getConfig = mock(() => Promise.reject(new Error("connection dropped")));
    setupB.api.config.onConfigChanged = () => new Promise<never>(() => undefined);
    mockApi = setupB.api;
    view.rerender(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
    expect(view.queryByText(/Disabled by the environment/i)).toBeNull();
  });

  test("a failed refresh drops the environment lock with the rest of the backend state", async () => {
    const { api } = createMockAPI({ telemetryEnabled: true, telemetryDisabledByEnv: true });
    const pushResolvers = new Set<() => void>();
    api.config.onConfigChanged = () =>
      Promise.resolve(
        (async function* () {
          for (;;) {
            await new Promise<void>((resolve) => {
              pushResolvers.add(resolve);
            });
            yield;
          }
        })()
      );
    mockApi = api;
    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );
    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.hasAttribute("disabled")).toBe(true);
      expect(pushResolvers.size).toBeGreaterThan(0);
    });

    // A change notification whose re-read fails leaves the backend's state,
    // environment included, unknown: indeterminate renders ON.
    api.config.getConfig = mock(() => Promise.reject(new Error("connection dropped")));
    const waiting = [...pushResolvers];
    pushResolvers.clear();
    for (const resolve of waiting) resolve();

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle.hasAttribute("disabled")).toBe(false);
    });
  });

  test("disables the telemetry switch while the API is unavailable", () => {
    // Browser-mode outage: APIProvider keeps settings mounted with api: null.
    mockApi = null;

    const view = render(
      <APIContext.Provider
        value={{
          status: "connecting",
          api: null,
          error: null,
          authenticate: () => undefined,
          retry: () => undefined,
        }}
      >
        <ThemeProvider forcedTheme="dark">
          <UsageTelemetrySetting />
        </ThemeProvider>
      </APIContext.Provider>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    // A privacy toggle must not accept a change it cannot deliver: the switch
    // is disabled and a click leaves the conservative ON state untouched.
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  test("renders the telemetry switch ON when backend truth is unreachable after a failed write", async () => {
    const { api, updateTelemetryEnabledMock } = createMockAPI({ telemetryEnabled: true });
    api.config.updateTelemetryEnabled = updateTelemetryEnabledMock.mockImplementation(() =>
      Promise.reject(new Error("connection dropped"))
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });

    // After the initial load, make the reconciliation getConfig fail too, so
    // the disable attempt ends with no confirmed backend state.
    api.config.getConfig = mock(() => Promise.reject(new Error("connection dropped")));

    fireEvent.click(toggle);

    // Indeterminate outcome must render ON: the disable may not have landed,
    // and a privacy switch must not read "off" while collection may continue.
    await waitFor(() => {
      expect(updateTelemetryEnabledMock).toHaveBeenCalledWith({ enabled: false });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  test("a superseded telemetry write failure does not clobber the latest choice", async () => {
    const { api, updateTelemetryEnabledMock } = createMockAPI({ telemetryEnabled: false });
    const deferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    api.config.updateTelemetryEnabled = updateTelemetryEnabledMock.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          deferred.push({ resolve, reject });
        })
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <UsageTelemetrySetting />
      </TestProviders>
    );

    const toggle = view.getByRole("switch", { name: "Toggle Usage Telemetry" });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });

    // Rapid on → off → on; writes are serialized so only the first is in flight.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await waitFor(() => {
      expect(deferred.length).toBe(1);
    });

    // The first write fails only after later intents were queued: its failure
    // handling is superseded and must not touch the switch.
    deferred[0].reject(new Error("write failed"));

    await waitFor(() => {
      expect(deferred.length).toBe(2);
    });
    deferred[1].resolve();
    await waitFor(() => {
      expect(deferred.length).toBe(3);
    });
    deferred[2].resolve();

    await waitFor(() => {
      expect(updateTelemetryEnabledMock).toHaveBeenCalledTimes(3);
      expect(updateTelemetryEnabledMock).toHaveBeenLastCalledWith({ enabled: true });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  test("renders the worktree archive behavior copy and loads the saved value", async () => {
    const { view } = renderGeneralSection({
      coderWorkspaceArchiveBehavior: "delete",
      worktreeArchiveBehavior: "delete",
    });

    expect(view.getByText("Worktree archive behavior")).toBeTruthy();
    expect(view.getByText(/snapshotted so they can be restored on unarchive/i)).toBeTruthy();

    await waitFor(() => {
      expect(getSelectTrigger(view, "Worktree archive behavior").textContent).toContain(
        "Delete checkout"
      );
    });
  });

  test("persists the selected worktree archive behavior with the current coder behavior", async () => {
    const { updateCoderPrefsMock, view } = renderGeneralSection({
      coderWorkspaceArchiveBehavior: "delete",
      worktreeArchiveBehavior: DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
    });

    await waitFor(() => {
      expect(getSelectTrigger(view, "Worktree archive behavior").textContent).toContain(
        "Keep checkout"
      );
    });

    await chooseSelectOption(view, "Worktree archive behavior", "Snapshot and delete");

    await waitFor(() => {
      expect(updateCoderPrefsMock).toHaveBeenCalledWith({
        coderWorkspaceArchiveBehavior: "delete",
        worktreeArchiveBehavior: "snapshot",
      });
    });
  });

  test("serializes rapid worktree archive behavior writes so only the latest value is persisted", async () => {
    const { api, updateCoderPrefsMock } = createMockAPI();
    let resolveFirstUpdate: (() => void) | undefined;
    let resolveSecondUpdate: (() => void) | undefined;

    api.config.updateCoderPrefs = updateCoderPrefsMock.mockImplementation(
      ({
        coderWorkspaceArchiveBehavior: _coderWorkspaceArchiveBehavior,
        worktreeArchiveBehavior: _worktreeArchiveBehavior,
      }: {
        coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
        worktreeArchiveBehavior: WorktreeArchiveBehavior;
      }) =>
        new Promise<void>((resolve) => {
          if (!resolveFirstUpdate) {
            resolveFirstUpdate = resolve;
            return;
          }

          resolveSecondUpdate = resolve;
        })
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <FormerGeneralSettings />
      </TestProviders>
    );

    await waitFor(() => {
      expect(getSelectTrigger(view, "Worktree archive behavior").textContent).toContain(
        "Keep checkout"
      );
    });

    await chooseSelectOption(view, "Worktree archive behavior", "Delete checkout");

    await waitFor(() => {
      expect(updateCoderPrefsMock).toHaveBeenCalledTimes(1);
      expect(updateCoderPrefsMock).toHaveBeenNthCalledWith(1, {
        coderWorkspaceArchiveBehavior: DEFAULT_CODER_ARCHIVE_BEHAVIOR,
        worktreeArchiveBehavior: "delete",
      });
    });

    await chooseSelectOption(view, "Worktree archive behavior", "Snapshot and delete");
    expect(updateCoderPrefsMock).toHaveBeenCalledTimes(1);

    resolveFirstUpdate?.();

    await waitFor(() => {
      expect(updateCoderPrefsMock).toHaveBeenCalledTimes(2);
      expect(updateCoderPrefsMock).toHaveBeenNthCalledWith(2, {
        coderWorkspaceArchiveBehavior: DEFAULT_CODER_ARCHIVE_BEHAVIOR,
        worktreeArchiveBehavior: "snapshot",
      });
    });

    resolveSecondUpdate?.();
  });

  test("re-enables archive settings with defaults after config load errors", async () => {
    const { api, updateCoderPrefsMock } = createMockAPI({
      worktreeArchiveBehavior: DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
    });
    // The shared AppConfigStore fetches too, so settle every pending call.
    const rejectGetConfig: Array<(error?: unknown) => void> = [];
    api.config.getConfig = mock(
      () =>
        new Promise<MockConfig>((_resolve, reject) => {
          rejectGetConfig.push(reject);
        })
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <FormerGeneralSettings />
      </TestProviders>
    );

    await waitFor(() => {
      expect(rejectGetConfig.length).toBeGreaterThan(0);
    });

    const trigger = getSelectTrigger(view, "Worktree archive behavior");
    expect(trigger.hasAttribute("disabled")).toBe(true);

    for (const reject of rejectGetConfig) reject(new Error("config read failed"));

    await waitFor(() => {
      expect(trigger.hasAttribute("disabled")).toBe(false);
    });

    await chooseSelectOption(view, "Worktree archive behavior", "Delete checkout");

    await waitFor(() => {
      expect(updateCoderPrefsMock).toHaveBeenCalledWith({
        coderWorkspaceArchiveBehavior: DEFAULT_CODER_ARCHIVE_BEHAVIOR,
        worktreeArchiveBehavior: "delete",
      });
    });
  });

  test("disables archive settings until config finishes loading", async () => {
    const { api, getConfigMock, updateCoderPrefsMock } = createMockAPI({
      worktreeArchiveBehavior: DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
    });
    const loadedConfig = await getConfigMock();
    const resolveGetConfig: Array<(value: MockConfig) => void> = [];
    api.config.getConfig = mock(
      () =>
        new Promise<MockConfig>((resolve) => {
          resolveGetConfig.push(resolve);
        })
    );
    mockApi = api;

    const view = render(
      <TestProviders>
        <FormerGeneralSettings />
      </TestProviders>
    );

    await waitFor(() => {
      expect(resolveGetConfig.length).toBeGreaterThan(0);
    });

    const trigger = getSelectTrigger(view, "Worktree archive behavior");
    expect(trigger.hasAttribute("disabled")).toBe(true);

    fireEvent.mouseDown(trigger);
    expect(updateCoderPrefsMock).not.toHaveBeenCalled();

    for (const resolve of resolveGetConfig) {
      resolve({
        ...loadedConfig,
        coderWorkspaceArchiveBehavior: "delete",
        worktreeArchiveBehavior: DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
      });
    }

    await waitFor(() => {
      expect(updateCoderPrefsMock).not.toHaveBeenCalled();
      expect(trigger.hasAttribute("disabled")).toBe(false);
    });
  });
});
