// A delegated workspace turn running when Xum restarts, through the real startup:
// ServiceContainer.initializeCore (durable watchers, then task recovery), then
// runStartupHousekeeping (WorkspaceService.initialize's startup auto-retry, then TaskService's
// housekeeping), as the server (src/cli/server.ts) and the desktop app (src/desktop/main.ts) run
// it. Only the model is a fake: each stream stays live until the test ends.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { createConfigStores } from "@/node/config";
import { createStartedTurnHandle } from "@/node/services/agentSession.testHarness";
import { HistoryService } from "@/node/services/historyService";
import { ServiceContainer } from "@/node/services/serviceContainer";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import { waitForCondition } from "@/node/services/testDispatchHelpers";

const OWNER = "owner00001";
const TARGET = "target0001";
const HANDLE = "wst_restart_turn";
const TURN = {
  type: "workspace-turn-task",
  taskHandleId: HANDLE,
  ownerWorkspaceId: OWNER,
  turnId: "turn",
} as const;

let tempDir: string | undefined;
let services: ServiceContainer | undefined;
const streams = new AbortController();
afterEach(async () => {
  streams.abort();
  if (services != null) {
    await services.dispose();
    await services.shutdown();
    services = undefined;
  }
  if (tempDir != null) fs.rmSync(tempDir, { recursive: true, force: true });
});

/**
 * The state the previous run left: an owner, the target its turn runs in, the turn's handle
 * `running`, and the turn's prompt as the target's last row (the stream was under way).
 */
async function previousRun(disposable: boolean) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegated-turn-restart-"));
  const projectPath = path.join(tempDir, "repo");
  await fs.promises.mkdir(path.join(projectPath, "target"), { recursive: true });
  const stores = createConfigStores(tempDir);
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  await stores.config.editConfig((cfg) => {
    cfg.projects.set(projectPath, {
      workspaces: [
        {
          id: OWNER,
          name: "owner",
          path: projectPath,
          runtimeConfig: { type: "local" },
          createdAt,
        },
        {
          id: TARGET,
          name: "target",
          path: path.join(projectPath, "target"),
          runtimeConfig: { type: "local" },
          createdAt,
          creatorWorkspaceId: OWNER,
        },
      ],
    });
    return cfg;
  });
  await new TaskHandleStore(stores.config).upsertWorkspaceTurn({
    kind: "workspace_turn",
    ownerWorkspaceId: OWNER,
    workspaceId: TARGET,
    handleId: HANDLE,
    turnId: "turn",
    status: "running",
    createdAt,
    updatedAt: createdAt,
    createdWorkspace: true,
    disposableWorkspace: disposable,
    attentionPolicy: "notify_on_terminal",
  });
  const prompt = await new HistoryService(stores.config).appendToHistory(
    TARGET,
    createMuxMessage("turn-prompt", "user", "Check the API reference.", {
      muxMetadata: TURN,
      retrySendOptions: { model: "anthropic:claude-sonnet-4-5", agentId: "exec" },
    })
  );
  expect(prompt.success).toBe(true);
  return { stores, projectPath };
}

/** Xum starts on that state, as the server and the desktop app do; returns what it did. */
async function restart(disposable: boolean) {
  const { stores, projectPath } = await previousRun(disposable);
  services = new ServiceContainer(stores);
  const turnStreams: Array<MuxMessageMetadata | undefined> = [];
  spyOn(services.aiService, "streamMessage").mockImplementation((options) => {
    if (options.workspaceId === TARGET) turnStreams.push(options.muxMetadata);
    return Promise.resolve(
      Ok(createStartedTurnHandle(streams.signal, `stream-${turnStreams.length}`))
    );
  });
  const sent: string[] = [];
  const send = services.workspaceService.sendMessage.bind(services.workspaceService);
  spyOn(services.workspaceService, "sendMessage").mockImplementation((...args) => {
    sent.push(args[0]);
    return send(...args);
  });
  const removed: string[] = [];
  const remove = services.workspaceService.remove.bind(services.workspaceService);
  spyOn(services.workspaceService, "remove").mockImplementation((...args) => {
    removed.push(args[0]);
    return remove(...args);
  });

  await services.initializeCore();
  await services.runStartupHousekeeping();
  // A turn that does not go on never streams: the outcome below says what happened instead.
  await waitForCondition(() => turnStreams.length > 0, { timeoutMs: 10_000 }).catch(
    () => undefined
  );
  // Room for a second stream of the turn (a startup auto-retry the first one did not settle).
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const record = await new TaskHandleStore(stores.config).getWorkspaceTurn(OWNER, HANDLE);
  return {
    status: record?.status,
    turnStreams: turnStreams.map((muxMetadata) =>
      muxMetadata?.type === "workspace-turn-task" ? muxMetadata.taskHandleId : "uncorrelated"
    ),
    ownerWakes: sent.filter((workspaceId) => workspaceId === OWNER).length,
    removed,
    targetKept:
      stores.config
        .loadConfigOrDefault()
        .projects.get(projectPath)
        ?.workspaces.some((workspace) => workspace.id === TARGET) === true,
  };
}

test("a restart continues a disposable target's running turn on its handle, in one stream", async () => {
  expect(await restart(true)).toEqual({
    status: "running",
    turnStreams: [HANDLE],
    ownerWakes: 0,
    removed: [],
    targetKept: true,
  });
}, 30_000);

// Pinned, not changed by the disposable re-drive: the sweep settles a kept target's turn
// interrupted, and the target's own startup auto-retry streams its tail with the turn's
// correlation, which revives the handle.
test("a restart continues a kept target's running turn through the target's own auto-retry", async () => {
  expect(await restart(false)).toEqual({
    status: "running",
    turnStreams: [HANDLE],
    ownerWakes: 0,
    removed: [],
    targetKept: true,
  });
}, 30_000);
