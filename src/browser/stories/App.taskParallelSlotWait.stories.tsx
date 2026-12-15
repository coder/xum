/**
 * A task(kind: "workspace") call over maxParallelAgentTasks: it waits for a parallel slot before
 * it creates anything, and its card shows its place in this Xum process's line meanwhile.
 */
import { waitFor } from "storybook/test";

import type { WorkspaceChatMessage } from "@/common/orpc/types";
import type { ParallelSlotWait } from "@/common/types/stream";
import { formatParallelSlotWait } from "@/common/utils/tools/parallelSlotWait";

import { setupSimpleChatStory } from "./helpers/chatSetup";
import { collapseRightSidebar } from "./helpers/uiState";
import { appMeta, AppWithMocks, PIXEL_DISABLED, type AppStory } from "./meta.js";
import { createAssistantMessage, createUserMessage } from "./mocks/messages";
import { STABLE_TIMESTAMP } from "./storyTime";

export default {
  ...appMeta,
  title: "App/TaskParallelSlotWait",
};

const WAIT: ParallelSlotWait = { place: 2, running: 32, maxParallel: 32 };

function setup(workspaceId: string) {
  collapseRightSidebar();
  return setupSimpleChatStory({
    workspaceId,
    workspaceName: "parallel-slots",
    projectName: "xum",
    messages: [
      createUserMessage("u1", "Fan the audit out to a workspace per package.", {
        historySequence: 1,
      }),
      createAssistantMessage("a1", "Starting one workspace per package.", { historySequence: 2 }),
    ],
    onChat: (chatWorkspaceId, emit: (message: WorkspaceChatMessage) => void) => {
      if (chatWorkspaceId !== workspaceId) return;
      // After the static history and its caught-up (also a 50 ms timer, queued first).
      setTimeout(() => {
        const messageId = "a3-streaming";
        emit({
          type: "stream-start",
          workspaceId,
          messageId,
          model: "anthropic:claude-sonnet-4-5",
          historySequence: 3,
          startTime: STABLE_TIMESTAMP,
        });
        emit({
          type: "tool-call-start",
          workspaceId,
          messageId,
          toolCallId: "call-workspace-task",
          toolName: "task",
          args: {
            kind: "workspace",
            title: "Audit src/node",
            prompt: "Audit src/node for unchecked tool inputs and report each one.",
            run_in_background: true,
          },
          tokens: 0,
          timestamp: STABLE_TIMESTAMP,
        });
        emit({
          type: "parallel-slot-wait",
          workspaceId,
          toolCallId: "call-workspace-task",
          wait: WAIT,
          timestamp: STABLE_TIMESTAMP,
        });
      }, 50);
    },
  });
}

async function waitForWaitingCard(canvasElement: HTMLElement) {
  await waitFor(
    () => {
      const card = canvasElement.querySelector('[data-component="TaskToolCall"]');
      if (!card?.textContent?.includes(formatParallelSlotWait(WAIT))) {
        throw new Error("The task card does not show its place in line yet");
      }
    },
    { timeout: 10000 }
  );
}

export const WaitingForSlot: AppStory = {
  render: () => <AppWithMocks setup={() => setup("ws-task-slot-wait")} />,
  parameters: { ...appMeta.parameters, pixel: PIXEL_DISABLED },
  play: async ({ canvasElement }) => {
    await waitForWaitingCard(canvasElement);
  },
};

/** The same card at phone width: the line wraps instead of overflowing. */
export const WaitingForSlotPhone: AppStory = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
  render: () => <AppWithMocks setup={() => setup("ws-task-slot-wait-phone")} />,
  parameters: { ...appMeta.parameters, pixel: PIXEL_DISABLED },
  play: async ({ canvasElement }) => {
    await waitForWaitingCard(canvasElement);
  },
};
