/**
 * Bash-only: a bridged `xum tool` call has no transcript row of its own, so each timeline entry it
 * records (timeline_event, notify, a task's creation, a workflow run's attach) must link to the
 * bash call that ran it. The entries go through the real bridge, the timeline's preview and the
 * transcript reveal the Timeline panel runs.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, expect, mock, test } from "bun:test";
import type { Tool } from "ai";
import { revealTimelineTarget } from "@/browser/utils/timelineReveal";
import { StreamingMessageAggregator } from "@/browser/utils/messages/StreamingMessageAggregator";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import type { TimelineEvent } from "@/common/orpc/schemas/timeline";
import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import type { WorkflowRunRecord } from "@/common/types/workflow";
import { createRecordingDesktopNotifications } from "@/node/services/desktopNotifications/recordingDesktopNotifications.testHarness";
import { DisposableTempDir } from "@/node/services/tempDir";
import type { TaskService } from "@/node/services/taskService";
import { createTestHistoryService } from "@/node/services/testHistoryService";
import { TimelineService } from "@/node/services/timelineService";
import { createNotifyTool } from "@/node/services/tools/notify";
import { createTaskTool } from "@/node/services/tools/task";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import { createTimelineEventTool } from "@/node/services/tools/timeline_event";
import { createWorkflowRunTool } from "@/node/services/tools/workflow_run";
import type { WorkspaceService } from "@/node/services/workspaceService";
import { installDom } from "../../../../tests/ui/dom";
import { XumToolBridgeService } from "./xumToolBridgeService";

const WORKSPACE_ID = "ws-timeline";
const MESSAGE_ID = "assistant-1";
const BASH_CALL_ID = "bash-1";
const BASH_DESCRIPTION = "Record the build";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The tools a bash-only turn serves through `xum tool`, wired to the workspace's timeline. */
async function bridgedTools(
  dir: string,
  timelineService: TimelineService
): Promise<Record<string, Tool>> {
  // Chat events reach the timeline the way WorkspaceService forwards them.
  const chat = new EventEmitter();
  cleanups.push(timelineService.subscribeToWorkspace(chat as unknown as WorkspaceService));
  const config = {
    ...createTestToolConfig(dir, { workspaceId: WORKSPACE_ID }),
    trusted: true,
    timelineService,
    desktopNotifications: createRecordingDesktopNotifications(),
    emitChatEvent: (message: unknown) => {
      chat.emit("chat", { workspaceId: WORKSPACE_ID, message });
    },
  };
  const taskService = {
    create: mock(() =>
      Ok({ taskId: "child-1", kind: "agent" as const, status: "running" as const })
    ),
    waitForAgentReport: () => Promise.resolve({ reportMarkdown: "done" }),
    markWorkflowRunTerminalAttentionSettled: () => Promise.resolve(),
  } as unknown as TaskService;
  const script = path.join(dir, "workflows", "w.js");
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, "export default function workflow() { return null; }\n");
  const run: WorkflowRunRecord = {
    id: "wfr_1",
    workspaceId: WORKSPACE_ID,
    workflow: { name: "w", description: "w", scope: "project", executable: true },
    source: "export default function workflow() { return null; }",
    sourceHash: "sha256:test",
    args: {},
    status: "completed",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:01.000Z",
    events: [],
    steps: [],
  };
  const workflowService = {
    startWorkflow: async (input: {
      onRunCreated?: (event: {
        runId: string;
        status: "pending";
        result: null;
        run: unknown;
      }) => Promise<void> | void;
    }) => {
      await input.onRunCreated?.({ runId: run.id, status: "pending", result: null, run: null });
      return { runId: run.id, status: "completed", result: null };
    },
    getRun: () => Promise.resolve(run),
  };
  return {
    timeline_event: createTimelineEventTool(config),
    notify: createNotifyTool(config),
    task: createTaskTool({ ...config, taskService }),
    workflow_run: createWorkflowRunTool({ ...config, taskService, workflowService }),
  };
}

/** What the Timeline panel shows for an entry: its preview, and where "Reveal" lands. */
async function previewAndReveal(
  timelineService: TimelineService,
  history: MuxMessage[],
  event: TimelineEvent
): Promise<{ kind: string; preview: unknown; reveal: string; revealed: unknown[] }> {
  const anchor = event.anchor ?? {};
  const preview = await timelineService.previewAnchor(WORKSPACE_ID, anchor);
  const aggregator = new StreamingMessageAggregator("2026-12-11T00:00:00.000Z");
  aggregator.loadHistoricalMessages(history, false, { mode: "replace" });
  const cleanupDom = installDom();
  const revealed: unknown[] = [];
  const listener = (domEvent: Event) => revealed.push((domEvent as CustomEvent).detail);
  window.addEventListener("mux:revealTimelineAnchor", listener);
  try {
    const reveal = await revealTimelineTarget({
      workspaceId: WORKSPACE_ID,
      // The panel's target for an entry with a message id.
      getTarget: () => ({ messageId: anchor.messageId, toolCallId: anchor.toolCallId }),
      workspaceStore: {
        getWorkspaceState: () => ({
          messages: aggregator.getDisplayedMessages(),
          muxMessages: history,
          hasOlderHistory: false,
        }),
        loadOlderHistory: () => Promise.resolve("exhausted"),
      },
      pinTarget: () => undefined,
    });
    return { kind: event.kind, preview, reveal, revealed };
  } finally {
    window.removeEventListener("mux:revealTimelineAnchor", listener);
    cleanupDom();
  }
}

test("every timeline entry a bridged call records opens the bash card that ran it", async () => {
  const testHistory = await createTestHistoryService();
  cleanups.push(testHistory.cleanup);
  const timelineService = new TimelineService(testHistory.config, testHistory.historyService);
  cleanups.push(() => timelineService.flush());
  const home = new DisposableTempDir("bridged-timeline-anchors");
  cleanups.push(() => home[Symbol.dispose]());
  const bridge = new XumToolBridgeService({
    xumHome: home.path,
    cliLaunch: { execPath: process.execPath, entry: "unused", electron: false },
  });
  cleanups.push(() => bridge.stop());

  const turn = bridge.forTurn({
    workspaceId: WORKSPACE_ID,
    messageId: MESSAGE_ID,
    agentId: "exec",
  });
  turn.publishTools(await bridgedTools(home.path, timelineService));
  const grant = await turn.bash.openCall(BASH_CALL_ID);
  if (grant === null) throw new Error("expected a bridge grant");
  const calls: Array<[string, unknown]> = [
    ["timeline_event", { description: "Build is green" }],
    ["notify", { title: "Build done" }],
    ["task", { agentId: "explore", prompt: "look", title: "Look" }],
    ["workflow_run", { script_path: "./workflows/w.js" }],
  ];
  for (const [name, input] of calls) {
    const answer = await fetch(`${grant.env[XUM_TOOL_URL_ENV]}/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.env[XUM_TOOL_TOKEN_ENV]}` },
      body: JSON.stringify({ name, input }),
    });
    expect(`${name} ${answer.status}`).toBe(`${name} 200`);
  }
  // The bash call's row, as the turn persists it.
  const bashRow = createMuxMessage(
    MESSAGE_ID,
    "assistant",
    "",
    { historySequence: 1, timestamp: 1 },
    [
      {
        type: "dynamic-tool",
        toolCallId: BASH_CALL_ID,
        toolName: "bash",
        state: "output-available",
        input: { script: "xum tool timeline_event …", description: BASH_DESCRIPTION },
        output: { success: true, output: "ok", exitCode: 0, wall_duration_ms: 5 },
      },
    ]
  );
  await testHistory.historyService.appendToHistory(WORKSPACE_ID, bashRow);
  await timelineService.flush();

  const { events } = await timelineService.list(WORKSPACE_ID, {});
  const shown = [];
  for (const event of [...events].reverse()) {
    shown.push(await previewAndReveal(timelineService, [bashRow], event));
  }
  const bashCard = {
    preview: { role: "assistant", textExcerpt: BASH_DESCRIPTION },
    reveal: "revealed",
    revealed: [
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        messageId: MESSAGE_ID,
        toolCallId: BASH_CALL_ID,
      }),
    ],
  };
  expect(shown).toEqual([
    { kind: "agent.event", ...bashCard },
    { kind: "agent.notified", ...bashCard },
    { kind: "task.created", ...bashCard },
    { kind: "workflow.attached", ...bashCard },
  ]);
});
