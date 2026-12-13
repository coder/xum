import { PIXEL_DISABLED, lightweightMeta } from "@/browser/stories/meta.js";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ProvidersSection } from "./ProvidersSection.js";
import { SettingsSectionStory, setupSettingsStory } from "./settingsStoryUtils.js";

const meta: Meta = {
  ...lightweightMeta,
  title: "Settings/Sections/ProvidersSection",
  component: ProvidersSection,
  parameters: {
    pixel: PIXEL_DISABLED,
  },
};

export default meta;
type Story = StoryObj<typeof meta>;

export const ProvidersEmpty: Story = {
  render: () => (
    <SettingsSectionStory setup={() => setupSettingsStory({ providersConfig: {} })}>
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await waitFor(
      () => {
        if (canvas.queryAllByText(/No providers are currently enabled\./i).length === 0) {
          throw new Error("Expected empty providers message to render");
        }
      },
      { timeout: 5000 }
    );
  },
};

export const ProvidersConfigured: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true, baseUrl: "" },
            openai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              baseUrl: "https://custom.openai.com/v1",
            },
            xai: { apiKeySet: false, isEnabled: true, isConfigured: false, baseUrl: "" },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findAllByTitle(/^Configured$/i, {}, { timeout: 5000 });
  },
};

function localStoryProvider(baseUrl: string, model: string, displayName?: string) {
  return {
    apiKeySet: false,
    isEnabled: true,
    isConfigured: true,
    isCustom: true,
    providerType: "openai-compatible" as const,
    baseUrl,
    displayName,
    models: [model],
  };
}

export const LocalProviderIcons: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            omlx: localStoryProvider("http://127.0.0.1:8000/v1", "qwen3-8b"),
            // Only the base URL's port names this runtime, so the icon must come from the config.
            "gpu-box": localStoryProvider("http://gpu-box:11434/v1", "llama3.2"),
            "lm-studio": localStoryProvider("http://localhost:1234/v1", "gemma-3-12b"),
            "llama-cpp": localStoryProvider("http://127.0.0.1:8080/v1", "phi-4"),
            "local-vllm": localStoryProvider(
              "http://localhost:8001/v1",
              "mistral-small",
              "Local vLLM"
            ),
            "mac-studio": localStoryProvider("http://192.168.1.20:8000/v1", "qwen3-32b"),
            proxy: localStoryProvider("https://proxy.example.com/v1", "gpt-proxy"),
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    const expectedIcons: Array<[RegExp, string]> = [
      [/omlx/i, "oMLX"],
      [/gpu-box/i, "Ollama"],
      [/lm-studio/i, "LM Studio"],
      [/llama-cpp/i, "llama.cpp"],
      [/Local vLLM/, "vLLM"],
    ];
    for (const [providerName, iconTitle] of expectedIcons) {
      const header = await canvas.findByRole("button", { name: providerName }, { timeout: 5000 });
      await within(header).findByTitle(iconTitle);
    }

    const expectedFallbacks: Array<[RegExp, string]> = [
      [/mac-studio/i, ".lucide-cpu"],
      [/proxy/i, ".lucide-server"],
    ];
    for (const [providerName, iconSelector] of expectedFallbacks) {
      const header = await canvas.findByRole("button", { name: providerName });
      await expect(header.querySelector(iconSelector)).not.toBeNull();
    }
  },
};

export const ProvidersEnvSourced: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            openai: {
              apiKeySet: false,
              apiKeySource: "env",
              isEnabled: true,
              isConfigured: true,
              baseUrlSource: "env",
              baseUrlResolved: "https://env.openai.test/v1",
            },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  parameters: {
    pixel: PIXEL_DISABLED,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    const openaiButton = await canvas.findByRole("button", { name: /openai/i });
    await userEvent.click(openaiButton);

    await canvas.findByText("https://env.openai.test/v1");
    await waitFor(() => {
      if (canvas.queryAllByText(/Set by env vars\./i).length < 2) {
        throw new Error("Expected env source labels for OpenAI key and base URL");
      }
    });
  },
};

/**
 * Pinned phone viewport for the rows that overflowed at narrow widths: the OpenAI
 * default-auth toggle must wrap inside the card, and the custom-provider "Add provider"
 * button must keep its label width (AGENTS.md Storybook responsive rule).
 */
export const ProvidersPhoneViewport: Story = {
  globals: {
    viewport: { value: "mobile1", isRotated: false },
  },
  parameters: {
    layout: "fullscreen",
    // The meta disables Pixel; parameters deep-merge, so re-enable explicitly.
    pixel: { exclude: false, matrix: { themes: ["dark"], viewports: ["phone"] } },
  },
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            meta: { apiKeySet: false, isEnabled: true, isConfigured: false },
            openai: {
              apiKeySet: false,
              apiKeySource: "env",
              isEnabled: true,
              isConfigured: true,
              baseUrlSource: "env",
              baseUrlResolved: "https://env.openai.test/v1",
            },
          },
        })
      }
    >
      {/* Fixed phone width so the play's overflow assertions hold in the CI
          test-runner too, which ignores viewport globals (AGENTS.md). 375px matches
          the `mobile1` viewport global; maxWidth keeps the frame inside narrower views. */}
      <div data-testid="phone-frame" style={{ width: 375, maxWidth: "100%" }}>
        <ProvidersSection />
      </div>
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = canvas.getByTestId("phone-frame").getBoundingClientRect();

    await userEvent.click(await canvas.findByRole("button", { name: /openai/i }));
    const apiKeyOption = await canvas.findByText("Use OpenAI API key by default");
    const toggle = apiKeyOption.closest("[role='group']");
    if (!(toggle instanceof HTMLElement)) {
      throw new Error("Expected the default-auth toggle group");
    }
    await expect(toggle.getBoundingClientRect().right).toBeLessThanOrEqual(frame.right);

    const addProvider = await canvas.findByRole("button", { name: "Add provider" });
    await expect(addProvider.getBoundingClientRect().right).toBeLessThanOrEqual(frame.right);
    await expect(addProvider.scrollWidth).toBeLessThanOrEqual(addProvider.clientWidth);
    // Chromium never shrinks a nowrap button below its label, but iOS Safari did:
    // the button must opt out of flex shrinking for the label to stay inside it.
    await expect(getComputedStyle(addProvider).flexShrink).toBe("0");

    // First-class Meta uses the same credential form and stays inside the phone card.
    const metaButton = await canvas.findByRole("button", { name: /^Meta/ });
    await expect(metaButton.getBoundingClientRect().right).toBeLessThanOrEqual(frame.right);
    await expect(metaButton.querySelector("svg path")).not.toBeNull();
    await userEvent.click(metaButton);
    const keyLink = await canvas.findByRole("link", { name: /Get API Key/ });
    await expect(keyLink.getBoundingClientRect().right).toBeLessThanOrEqual(frame.right);
    await expect(keyLink).toHaveAttribute("href", "https://dev.meta.ai/docs");
  },
};

export const XAIProcessingMode: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            xai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              serviceTier: "priority",
            },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const xaiButton = await canvas.findByRole("button", { name: /xAI/i });
    await userEvent.click(xaiButton);
    await canvas.findByText("fast (priority)");
  },
};

export const OpenAICyberModelEnabled: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            openai: {
              apiKeySet: true,
              isEnabled: true,
              isConfigured: true,
              cyberModelEnabled: true,
            },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /openai/i }));
    await expect(await canvas.findByRole("switch", { name: "Enable cyber model" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  },
};

export const ProvidersExpanded: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            anthropic: { apiKeySet: true, isEnabled: true, isConfigured: true, baseUrl: "" },
            openai: { apiKeySet: false, isEnabled: true, isConfigured: false, baseUrl: "" },
            xai: { apiKeySet: false, isEnabled: true, isConfigured: false, baseUrl: "" },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    const openaiButton = await canvas.findByRole("button", { name: /openai/i });
    await userEvent.click(openaiButton);

    await canvas.findByRole("link", { name: /get api key/i });
  },
};

export const CoderModelRouting: Story = {
  render: () => (
    <SettingsSectionStory
      setup={() =>
        setupSettingsStory({
          providersConfig: {
            coder: {
              apiKeySet: false,
              isEnabled: true,
              isConfigured: true,
              deploymentUrl: "https://coder.example.com",
              coderOauthSet: true,
              discoveredProviders: [
                { name: "anthropic", type: "anthropic" },
                { name: "anthropic-bedrock", type: "anthropic" },
                { name: "openai", type: "openai" },
                { name: "bedrock-mantle-us-west-2", type: "bedrock" },
              ],
              canonicalRoutes: { anthropic: "anthropic-bedrock", openai: "openai-removed" },
            },
          },
        })
      }
    >
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /^Coder/ }));
    await canvas.findByText("Model routing");
    await canvas.findByText(/openai-removed is not a known OpenAI provider/);
    await userEvent.click(canvas.getByRole("combobox", { name: "OpenAI Coder provider" }));
    await within(canvasElement.ownerDocument.body).findByRole("option", {
      name: "bedrock-mantle-us-west-2",
    });
  },
};

/** The Bash commands switch saves through the API and stays on. */
export const BashCommandsSwitch: Story = {
  render: () => (
    <SettingsSectionStory setup={() => setupSettingsStory({ providersConfig: {} })}>
      <ProvidersSection />
    </SettingsSectionStory>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = await canvas.findByRole(
      "switch",
      { name: "Count AI calls from bash commands" },
      { timeout: 5000 }
    );
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    await userEvent.click(toggle);
    // A failed save rolls the switch back.
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  },
};
