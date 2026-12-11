import { useRef } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { APIProvider, type APIClient } from "@/browser/contexts/API";
import { ThemeProvider } from "@/browser/contexts/ThemeContext";
import { PIXEL_DISABLED } from "@/browser/stories/meta.js";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import type { SshPromptEvent, SshPromptRequest } from "@/common/orpc/schemas/ssh";

import { SshPromptDialog } from "./SshPromptDialog";

function clientWithPrompt(request: SshPromptRequest): APIClient {
  const client = createMockORPCClient();
  async function* events(): AsyncGenerator<SshPromptEvent> {
    yield { type: "request", ...request };
    // Keep the subscription open so the dialog stays up.
    await new Promise<never>(() => undefined);
  }
  const prompt = {
    subscribe: () => Promise.resolve(events()),
    respond: () => Promise.resolve({ success: true, data: undefined }),
  } as unknown as APIClient["ssh"]["prompt"];
  return { ...client, ssh: { ...client.ssh, prompt } };
}

function SshPromptStory(props: { request: SshPromptRequest }) {
  const clientRef = useRef<APIClient | null>(null);
  clientRef.current ??= clientWithPrompt(props.request);
  return (
    <ThemeProvider>
      <APIProvider client={clientRef.current}>
        <SshPromptDialog />
      </APIProvider>
    </ThemeProvider>
  );
}

const meta: Meta<typeof SshPromptDialog> = {
  title: "Components/SshPromptDialog",
  component: SshPromptDialog,
  parameters: { layout: "fullscreen" },
};

export default meta;

type Story = StoryObj<typeof meta>;

// A clone endpoint's server can word its prompt like a local key-passphrase request.
export const CloneCredentialPrompt: Story = {
  // The Pixel snapshot budget is full; the dialog tests cover the endpoint and its order.
  parameters: { pixel: PIXEL_DISABLED },
  render: () => (
    <SshPromptStory
      request={{
        requestId: "story-credential",
        kind: "credential",
        prompt: "Enter passphrase for key '/Users/test/.ssh/id_ed25519':",
        secret: true,
        cloneEndpoint: { host: "git.example.com", port: 2222 },
      }}
    />
  ),
};
