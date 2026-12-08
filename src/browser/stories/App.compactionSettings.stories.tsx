import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { wrapAsyncIterator } from "@orpc/shared";
import type { APIClient } from "@/browser/contexts/API";
import { appMeta, AppWithMocks, type AppStory } from "./meta.js";
import { getSettingsDialog, openSettingsDialog } from "./storyPlayHelpers";
import { expandLeftSidebar } from "./helpers/uiState";
import { setupSettingsStory } from "@/browser/features/Settings/Sections/settingsStoryUtils";
import { getAppConfigStore } from "@/browser/stores/AppConfigStore";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";

export default { ...appMeta, title: "App/CompactionSettings" };

const set = fn<APIClient["experiments"]["set"]>();

function setupCompactionSettings(mode: "legacy" | "defaults" | "conflict" = "legacy") {
  expandLeftSidebar();
  const client = setupSettingsStory({
    experiments: {
      ...(mode === "defaults"
        ? {}
        : {
            [EXPERIMENT_IDS.CONTINUOUS_COMPACTION]: mode === "legacy",
            [EXPERIMENT_IDS.TOKEN_BUDGET]: true,
          }),
      [EXPERIMENT_IDS.MEMORY]: true,
      [EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING]: mode === "conflict",
      [EXPERIMENT_IDS.RLM]: mode === "conflict",
    },
  });
  set.mockReset();
  set.mockImplementation(client.experiments.set);
  client.experiments = {
    set,
    // The flight recorder status stream: off, like a fresh profile.
    onPerfFlightRecorderChange: () =>
      Promise.resolve(
        wrapAsyncIterator(
          (async function* () {
            yield await Promise.resolve({ enabled: false, state: "off" as const });
          })(),
          {}
        )
      ),
  };
  return client;
}

async function openCompactionSettings(canvasElement: HTMLElement) {
  const canvas = within(await openSettingsDialog(canvasElement));
  // Compaction is agent context behavior: it lives in Settings → Behavior.
  await userEvent.click(await canvas.findByRole("button", { name: "Behavior" }));
  const trigger = await canvas.findByRole("combobox", { name: "Compaction strategy" });
  trigger.scrollIntoView({ block: "center" });
  return trigger;
}

async function expectPersistedStrategy(continuous: boolean, budget: boolean) {
  await waitFor(async () => {
    const experiments = getAppConfigStore().getSnapshot()?.experiments;
    await expect(experiments?.[EXPERIMENT_IDS.CONTINUOUS_COMPACTION] === true).toBe(continuous);
    await expect(experiments?.[EXPERIMENT_IDS.TOKEN_BUDGET] === true).toBe(budget);
  });
}

async function expectStrategyWrites(continuous: boolean, budget: boolean) {
  await waitFor(async () => expect(set).toHaveBeenCalledTimes(2));
  await expect(set).toHaveBeenCalledWith({
    experimentId: EXPERIMENT_IDS.CONTINUOUS_COMPACTION,
    enabled: continuous,
  });
  await expect(set).toHaveBeenCalledWith({
    experimentId: EXPERIMENT_IDS.TOKEN_BUDGET,
    enabled: budget,
  });
}

async function dismissWithoutChoosing(trigger: HTMLElement) {
  await userEvent.click(trigger);
  await userEvent.keyboard("{Escape}");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(set).not.toHaveBeenCalled();
}

async function selectStrategy(trigger: HTMLElement, name: string) {
  set.mockClear();
  await userEvent.click(trigger);
  const body = within(trigger.ownerDocument.body);
  await userEvent.click(await body.findByRole("option", { name }));
  // Radix commits the choice asynchronously; asserting synchronously threw on
  // loaded Pixel runners and captured a half-finished interaction.
  await waitFor(() => expect(trigger).toHaveTextContent(name));
}

/** Token Budget's skill re-attach switch: on by default, saved off, and inside a phone viewport. */
async function toggleCarrySkills() {
  const canvas = within(getSettingsDialog());
  const toggle = await canvas.findByRole("switch", {
    name: "Toggle re-attaching invoked skills after a rollover",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await userEvent.click(toggle);
  await waitFor(() =>
    expect(getAppConfigStore().getSnapshot()?.userPreferences?.ai?.tokenBudgetCarrySkills).toBe(
      false
    )
  );
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  if (window.innerWidth < 768) {
    await expect(toggle.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  }
}

async function exerciseCompactionSettings(canvasElement: HTMLElement) {
  const trigger = await openCompactionSettings(canvasElement);
  await waitFor(() => expect(trigger).toHaveTextContent("Continuous"));
  await expectPersistedStrategy(true, true);
  await dismissWithoutChoosing(trigger);

  // Real Radix must commit an explicit choice even when legacy flags display that same value.
  await selectStrategy(trigger, "Continuous");
  await expectPersistedStrategy(true, false);
  await expectStrategyWrites(true, false);
  await selectStrategy(trigger, "Token Budget");
  await expectPersistedStrategy(false, true);
  await expectStrategyWrites(false, true);
  await toggleCarrySkills();
  await selectStrategy(trigger, "Summarize");
  await expectPersistedStrategy(false, false);
  await expectStrategyWrites(false, false);

  // Leave the menu open to capture all three choices at desktop and phone widths.
  await userEvent.click(trigger);
  const body = within(trigger.ownerDocument.body);
  const listbox = await body.findByRole("listbox");
  await expect(within(listbox).getAllByRole("option")).toHaveLength(3);
  for (const name of ["Summarize", "Continuous", "Token Budget"]) {
    await expect(within(listbox).getByRole("option", { name })).toBeVisible();
  }
  // The Storybook runner ignores viewport globals; only assert phone bounds at narrow widths.
  if (window.innerWidth < 768) {
    await expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(listbox.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    await expect(listbox.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  }
}

export const Desktop: AppStory = {
  globals: { viewport: { value: "desktop", isRotated: false } },
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["desktop"] } } },
  render: () => <AppWithMocks setup={() => setupCompactionSettings()} />,
  play: async ({ canvasElement }) => exerciseCompactionSettings(canvasElement),
};

export const Phone: AppStory = {
  ...Desktop,
  globals: { viewport: { value: "phone", isRotated: false } },
  parameters: {
    viewport: {
      options: {
        phone: {
          name: "Phone",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
    pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone"] } },
  },
  play: async ({ canvasElement }) => exerciseCompactionSettings(canvasElement),
};

export const ExplicitSummarize: AppStory = {
  render: () => <AppWithMocks setup={() => setupCompactionSettings("defaults")} />,
  play: async ({ canvasElement }) => {
    const trigger = await openCompactionSettings(canvasElement);
    await expect(trigger).toHaveTextContent("Summarize");
    await expectPersistedStrategy(false, false);
    await dismissWithoutChoosing(trigger);
    // Keyboard activation must commit the current default just like a pointer selection.
    await userEvent.click(trigger);
    const option = within(trigger.ownerDocument.body).getByRole("option", { name: "Summarize" });
    option.focus();
    await userEvent.keyboard("{Enter}");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expectPersistedStrategy(false, false);
    await expectStrategyWrites(false, false);
  },
};

export const TokenBudgetConflict: AppStory = {
  render: () => <AppWithMocks setup={() => setupCompactionSettings("conflict")} />,
  play: async ({ canvasElement }) => {
    const trigger = await openCompactionSettings(canvasElement);
    const canvas = within(getSettingsDialog());
    await waitFor(() => expect(trigger).toHaveTextContent("Token Budget"));
    const warning = canvas.getByRole("status");
    await expect(warning).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-describedby", warning.id);
    await selectStrategy(trigger, "Continuous");
    await waitFor(() => expect(canvas.queryByRole("status")).toBeNull());
    await selectStrategy(trigger, "Token Budget");
    await expectPersistedStrategy(false, true);
    await expect(await canvas.findByRole("status")).toBeVisible();
  },
};
