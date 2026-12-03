import { getAppConfigStore } from "@/browser/stores/AppConfigStore";
import { useEffect, useRef } from "react";
import type { FC, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { TooltipProvider } from "@/browser/components/Tooltip/Tooltip";
import { APIProvider, type APIClient } from "@/browser/contexts/API";
import { ThemeProvider } from "@/browser/contexts/ThemeContext";
import { updatePersistedState } from "@/browser/hooks/usePersistedState";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import { PIXEL_DISABLED } from "@/browser/stories/meta.js";
import { textContrast } from "@/browser/stories/helpers/contrast";
import { getMCPTestResultsKey } from "@/common/constants/storage";
import type { MCPServerInfo } from "@/common/types/mcp";
import type { MCPOAuthAuthStatus } from "@/common/types/mcpOauth";
import type { Secret } from "@/common/types/secrets";

import { MCPSettingsSection } from "./MCPSettingsSection";

const MOCK_TOOLS = [
  "file_read",
  "file_write",
  "bash",
  "web_search",
  "web_fetch",
  "todo_write",
  "todo_read",
  "status_set",
];

const POSTHOG_TOOLS = [
  "add-insight-to-dashboard",
  "dashboard-create",
  "dashboard-delete",
  "dashboard-get",
  "dashboards-get-all",
  "dashboard-update",
  "docs-search",
  "error-details",
  "list-errors",
  "create-feature-flag",
  "delete-feature-flag",
  "feature-flag-get-all",
  "experiment-get-all",
  "experiment-create",
];

const GLOBAL_MCP_CACHE_KEY = getMCPTestResultsKey("__global__");

interface MCPSectionStoryOptions {
  servers?: Record<string, MCPServerInfo>;
  mcpOauthAuthStatus?: Map<string, MCPOAuthAuthStatus>;
  testResults?: Record<string, string[]>;
  secrets?: Secret[];
  preCacheTools?: boolean;
  mcpAppViewDomainsListError?: string;
}

function setupMCPSettingsSectionStory(options: MCPSectionStoryOptions = {}): APIClient {
  // User rationale: stories should render each scenario directly at the component level,
  // without inheriting stale app-shell MCP cache from prior stories.
  updatePersistedState(GLOBAL_MCP_CACHE_KEY, {});

  if (options.preCacheTools && options.testResults) {
    const cachedResults: Record<
      string,
      {
        result: { success: true; tools: string[] };
        testedAt: number;
      }
    > = {};

    for (const [serverName, tools] of Object.entries(options.testResults)) {
      cachedResults[serverName] = {
        result: { success: true, tools },
        testedAt: Date.now(),
      };
    }

    updatePersistedState(GLOBAL_MCP_CACHE_KEY, cachedResults);
  }

  const mcpTestResults = new Map<string, { success: true; tools: string[] }>();
  if (options.testResults) {
    for (const [serverName, tools] of Object.entries(options.testResults)) {
      mcpTestResults.set(serverName, { success: true, tools });
    }
  }

  return createMockORPCClient({
    globalMcpServers: options.servers ?? {},
    globalSecrets: options.secrets ?? [],
    mcpTestResults,
    mcpOauthAuthStatus: options.mcpOauthAuthStatus,
    mcpAppViewDomainsListError: options.mcpAppViewDomainsListError,
  });
}

const MCPSettingsSectionStoryShell: FC<{ setup: () => APIClient; children: ReactNode }> = ({
  setup,
  children,
}) => {
  const setupRef = useRef(setup);
  const clientRef = useRef<APIClient | null>(null);
  if (clientRef.current === null || setupRef.current !== setup) {
    setupRef.current = setup;
    clientRef.current = setup();
    getAppConfigStore().setClient(clientRef.current);
  }

  return (
    <ThemeProvider>
      <TooltipProvider>
        <APIProvider client={clientRef.current}>{children}</APIProvider>
      </TooltipProvider>
    </ThemeProvider>
  );
};

const withDesktopWindowApi = [
  (Story: FC) => {
    const originalApiRef = useRef(window.api);

    window.api = {
      platform: "darwin",
      versions: {
        node: "20.0.0",
        chrome: "120.0.0",
        electron: "28.0.0",
      },
      isRosetta: false,
    };

    useEffect(() => {
      const savedApi = originalApiRef.current;
      return () => {
        window.api = savedApi;
      };
    }, []);

    return <Story />;
  },
];

const meta: Meta<typeof MCPSettingsSection> = {
  title: "Features/Settings/Sections/MCPSettingsSection",
  component: MCPSettingsSection,
  parameters: {
    layout: "fullscreen",
  },
};

export default meta;

type Story = StoryObj<typeof meta>;

export const ProjectSettingsEmpty: Story = {
  render: () => (
    <MCPSettingsSectionStoryShell setup={() => setupMCPSettingsSectionStory()}>
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByText("MCP Servers");
    await canvas.findByText("No MCP servers configured yet.");
  },
};

const PLUGIN_SERVER_KEY = "plugin:0123456789abcdef:echo";
const setPluginEnabled = fn<APIClient["mcp"]["setEnabled"]>();

export const AgentPluginServer: Story = {
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() => {
        const client = setupMCPSettingsSectionStory({
          servers: {
            [PLUGIN_SERVER_KEY]: {
              transport: "stdio",
              command: "bun echo-mcp.ts",
              disabled: true,
              plugin: {
                pluginName: "hello-plugin",
                serverName: "echo",
                sourceScope: "global",
                sourceLocation: ".xum/plugins/hello-plugin",
              },
            },
          },
        });
        setPluginEnabled.mockReset().mockImplementation(client.mcp.setEnabled);
        client.mcp.setEnabled = setPluginEnabled;
        return client;
      }}
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = await canvas.findByRole("switch", { name: "Toggle hello-plugin/echo enabled" });
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    await expect(setPluginEnabled).toHaveBeenCalledWith({ name: PLUGIN_SERVER_KEY, enabled: true });
    await expect(toggle).toBeChecked();

    await userEvent.click(toggle);
    await expect(setPluginEnabled).toHaveBeenLastCalledWith({
      name: PLUGIN_SERVER_KEY,
      enabled: false,
    });
    await expect(toggle).not.toBeChecked();
  },
};

export const AgentPluginServerEnableError: Story = {
  ...AgentPluginServer,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = await canvas.findByRole("switch", { name: "Toggle hello-plugin/echo enabled" });
    const error = "Unable to save global MCP settings";
    let failToggle: () => void = () => {
      throw new Error("The toggle request has not started");
    };
    setPluginEnabled.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          failToggle = () => resolve({ success: false, error });
        })
    );

    await expect(toggle).toBeEnabled();
    await userEvent.click(toggle);
    await expect(setPluginEnabled).toHaveBeenCalledWith({ name: PLUGIN_SERVER_KEY, enabled: true });
    // Hold the backend response to prove both the optimistic state and its rollback.
    await expect(toggle).toBeChecked();
    failToggle();
    await waitFor(() => expect(toggle).not.toBeChecked());
    await expect(canvas.findByText(error)).resolves.toBeVisible();
  },
};

export const ProjectSettingsAddRemoteServerHeaders: Story = {
  parameters: {
    pixel: {
      // Chromium alternates the rounded form border's corner antialiasing by one shade. The full
      // interaction sequence remains covered by Storybook tests.
      exclude: true,
    },
  },
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          secrets: [
            { key: "MCP_TOKEN", value: "abc123" },
            { key: "MCP_TOKEN_DEV", value: "def456" },
          ],
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);

    const addServerSummary = await canvas.findByText(/^Add server$/i);
    await userEvent.click(addServerSummary);

    const transportLabel = await canvas.findByText("Transport");
    const transportContainer = transportLabel.closest("div");
    await expect(transportContainer).not.toBeNull();

    const transportSelect = await within(transportContainer as HTMLElement).findByRole("combobox");
    await userEvent.click(transportSelect);

    const httpOption = await body.findByRole("option", { name: /HTTP \(Streamable\)/i });
    await userEvent.click(httpOption);

    const headersLabel = await canvas.findByText(/HTTP headers \(optional\)/i);
    headersLabel.scrollIntoView({ block: "center" });

    const addHeaderButton = await canvas.findByRole("button", { name: /\+ Add header/i });
    await userEvent.click(addHeaderButton);

    const headerNameInputs = await canvas.findAllByPlaceholderText("Authorization");
    await userEvent.type(headerNameInputs[0], "Authorization");

    const secretToggles = await canvas.findAllByRole("radio", { name: "Secret" });
    await userEvent.click(secretToggles[0]);

    await expect(
      canvas.findByRole("button", { name: /Choose secret/i })
    ).resolves.toBeInTheDocument();

    const secretValueInput = await canvas.findByPlaceholderText("MCP_TOKEN");
    await userEvent.type(secretValueInput, "MCP_TOKEN");

    await userEvent.click(addHeaderButton);

    const headerNameInputsAfterSecond = canvas.getAllByPlaceholderText("Authorization");
    await userEvent.type(headerNameInputsAfterSecond[1], "X-Env");

    const textValueInput = await canvas.findByPlaceholderText("value");
    await userEvent.type(textValueInput, "prod");

    await expect(body.findByDisplayValue("Authorization")).resolves.toBeInTheDocument();
    await expect(body.findByDisplayValue("MCP_TOKEN")).resolves.toBeInTheDocument();
    await expect(body.findByDisplayValue("X-Env")).resolves.toBeInTheDocument();
    await expect(body.findByDisplayValue("prod")).resolves.toBeInTheDocument();
  },
};

export const ProjectSettingsWithServers: Story = {
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            mux: { transport: "stdio", command: "npx -y @anthropics/mux-server", disabled: false },
            posthog: { transport: "stdio", command: "npx -y posthog-mcp-server", disabled: false },
            filesystem: {
              transport: "stdio",
              command: "npx -y @anthropics/filesystem-server /tmp",
              disabled: false,
            },
          },
          testResults: {
            mux: MOCK_TOOLS,
            posthog: POSTHOG_TOOLS,
            filesystem: ["read_file", "write_file", "list_directory"],
          },
          preCacheTools: true,
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByText("mux");
    await canvas.findByText("posthog");
    await canvas.findByText("filesystem");
  },
};

export const ProjectSettingsMixedState: Story = {
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            mux: { transport: "stdio", command: "npx -y @anthropics/mux-server", disabled: false },
            posthog: { transport: "stdio", command: "npx -y posthog-mcp-server", disabled: true },
            filesystem: {
              transport: "stdio",
              command: "npx -y @anthropics/filesystem-server /tmp",
              disabled: false,
            },
          },
          testResults: {
            mux: MOCK_TOOLS,
            posthog: POSTHOG_TOOLS,
            filesystem: ["read_file", "write_file", "list_directory"],
          },
          preCacheTools: true,
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByText("posthog");
    await canvas.findByText("disabled");
  },
};

export const ProjectSettingsWithToolAllowlist: Story = {
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            mux: {
              transport: "stdio",
              command: "npx -y @anthropics/mux-server",
              disabled: false,
              toolAllowlist: ["file_read", "file_write", "bash"],
            },
          },
          testResults: {
            mux: MOCK_TOOLS,
          },
          preCacheTools: true,
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByText("mux");
    await canvas.findByText(/3\/8/);
  },
};

// #4300: small help text must meet WCAG AA (4.5:1) in both themes, and the
// Tools disclosure must show a focus ring on keyboard focus (global CSS
// removes the browser's default outline).
const helpTextAccessibilityPlay: Story["play"] = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  const disclosure = await canvas.findByRole("button", { name: /Tools: 3\/8/ });
  const helpTexts = [
    await canvas.findByText(/Configure global MCP servers/),
    within(disclosure).getByText(/Tools: 3\/8/),
    within(disclosure).getByText(/^\(.+\)$/),
  ];
  for (const helpText of helpTexts) {
    await expect(textContrast(helpText)).toBeGreaterThanOrEqual(4.5);
  }

  disclosure.focus();
  // Precondition: the runner reports script focus as keyboard-visible focus.
  await expect(disclosure.matches(":focus-visible")).toBe(true);
  const shadow = getComputedStyle(disclosure).boxShadow;
  await expect(shadow.replaceAll("rgba(0, 0, 0, 0)", "")).toMatch(/rgb|oklch|oklab|color\(/);
};

export const HelpTextAccessibilityLight: Story = {
  ...ProjectSettingsWithToolAllowlist,
  globals: { theme: "light" },
  // Behavioral contract only: ProjectSettingsWithToolAllowlist already snapshots
  // this layout, and the Pixel budget has no headroom for duplicate captures.
  parameters: { pixel: { exclude: true } },
  play: helpTextAccessibilityPlay,
};

export const HelpTextAccessibilityDark: Story = {
  ...ProjectSettingsWithToolAllowlist,
  globals: { theme: "dark" },
  // Behavioral contract only: ProjectSettingsWithToolAllowlist already snapshots
  // this layout, and the Pixel budget has no headroom for duplicate captures.
  parameters: { pixel: { exclude: true } },
  play: helpTextAccessibilityPlay,
};

export const ProjectSettingsOAuthNotLoggedIn: Story = {
  decorators: withDesktopWindowApi,
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            "remote-oauth": {
              transport: "http",
              url: "https://example.com/mcp",
              disabled: false,
            },
          },
          mcpOauthAuthStatus: new Map<string, MCPOAuthAuthStatus>([
            [
              "https://example.com/mcp",
              {
                serverUrl: "https://example.com/mcp",
                isLoggedIn: false,
                hasRefreshToken: false,
              },
            ],
          ]),
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);

    await body.findByText("remote-oauth");
    await body.findByText("Not logged in");
    await body.findByRole("button", { name: /^Login$/i });
  },
};

export const ProjectSettingsOAuthLoggedIn: Story = {
  decorators: withDesktopWindowApi,
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            "remote-oauth": {
              transport: "http",
              url: "https://example.com/mcp",
              disabled: false,
            },
          },
          mcpOauthAuthStatus: new Map<string, MCPOAuthAuthStatus>([
            [
              "https://example.com/mcp",
              {
                serverUrl: "https://example.com/mcp",
                isLoggedIn: true,
                hasRefreshToken: true,
                updatedAtMs: Date.now() - 60_000,
              },
            ],
          ]),
        })
      }
    >
      <MCPSettingsSection />
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);

    await body.findByText("remote-oauth");
    await body.findByText(/Logged in/i);

    const [moreActionsButton] = await body.findAllByRole("button", { name: "⋮" });
    if (!moreActionsButton) {
      throw new Error("OAuth actions menu button not found");
    }

    await userEvent.click(moreActionsButton);
    await body.findByRole("button", { name: /Re-login/i });
    await body.findByRole("button", { name: /^Logout$/i });
  },
};

/**
 * #6622: the server refused a tool call with 403 insufficient_scope. The tokens stay, and the row
 * names the scopes and the next step. Phone width: long scope URLs wrap. Out of Pixel snapshots
 * (snapshot budget); the play checks it.
 */
export const ProjectSettingsOAuthInsufficientScope: Story = {
  decorators: withDesktopWindowApi,
  parameters: { pixel: PIXEL_DISABLED },
  render: () => (
    <MCPSettingsSectionStoryShell
      setup={() =>
        setupMCPSettingsSectionStory({
          servers: {
            "remote-oauth": {
              transport: "http",
              url: "https://example.com/mcp",
              disabled: false,
            },
          },
          mcpOauthAuthStatus: new Map<string, MCPOAuthAuthStatus>([
            [
              "https://example.com/mcp",
              {
                serverUrl: "https://example.com/mcp",
                isLoggedIn: true,
                hasRefreshToken: true,
                updatedAtMs: Date.now() - 60_000,
                insufficientScopes: ["https://www.googleapis.com/auth/drive.file", "files.write"],
              },
            ],
          ]),
        })
      }
    >
      <div style={{ width: 375 }}>
        <MCPSettingsSection />
      </div>
    </MCPSettingsSectionStoryShell>
  ),
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await body.findByText(/Logged in/i);
    const scopes = "https://www.googleapis.com/auth/drive.file files.write";
    // By role, not by copy: the prompt is the status line that names the scopes.
    const prompt = (await body.findAllByRole("status")).find((el) =>
      el.textContent?.includes(scopes)
    );
    if (!prompt) throw new Error("The sign-in prompt must name the requested scopes");
    await expect(prompt.textContent).toContain(scopes);
    await expect(prompt.scrollWidth).toBeLessThanOrEqual(prompt.clientWidth + 1);
  },
};

// A failed load of the MCP App view-domain approvals shows its error with a Retry instead of an
// empty list (#6181). Phone width: the error wraps and Retry stays on screen.
export const ViewDomainsLoadErrorPhone: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
  // The test-runner ignores viewport globals; the wrapper enforces the width there too.
  render: () => (
    <div style={{ width: 375, maxWidth: "100%" }}>
      <MCPSettingsSectionStoryShell
        setup={() =>
          setupMCPSettingsSectionStory({ mcpAppViewDomainsListError: "The backend is busy" })
        }
      >
        <MCPSettingsSection />
      </MCPSettingsSectionStoryShell>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const error = await canvas.findByText(/Could not load allowed view domains: The backend/);
    const row = error.parentElement!;
    await expect(within(row).getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(375);
  },
};
