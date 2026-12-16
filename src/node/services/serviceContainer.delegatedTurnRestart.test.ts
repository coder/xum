// A delegated workspace turn running when Xum restarts, through the real startup:
// ServiceContainer.initializeCore (durable watchers, then task recovery), then
// runStartupHousekeeping (WorkspaceService.initialize's startup auto-retry, then TaskService's
// housekeeping), as the server (src/cli/server.ts) and the desktop app (src/desktop/main.ts) run
// it. Only the model is a fake: each stream stays live until the test ends.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createMuxMessage, type MuxMessageMetadata } from "@/common/types/message";
import { Ok } from "@/common/types/result";
import { createConfigStores } from "@/node/config";
import { createStartedTurnHandle } from "@/node/services/agentSession.testHarness";
import { HistoryService } from "@/node/services/historyService";
import { ServiceContainer } from "@/node/services/serviceContainer";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import type { WorkspaceTurnManager } from "@/node/services/workspaceTurnManager";
import { waitForCondition } from "@/node/services/testDispatchHelpers";

const OWNER = "owner00001";
const TARGET = "target0001";
const INNER_TARGET = "target0002";
const HANDLE = "wst_restart_turn";
const INNER_HANDLE = "wst_inner_turn";
const SIBLING_TARGET = "target0003";
const SIBLING_HANDLE = "wst_sibling_turn";

/** A turn the previous run left running: its owner, the target it runs in, and its handle. */
interface RunningTurn {
  ownerWorkspaceId: string;
  workspaceId: string;
  handleId: string;
  /** How long before this run the turn was created. */
  ageMs: number;
}

/** OWNER's turn in TARGET. */
const TURN: RunningTurn = {
  ownerWorkspaceId: OWNER,
  workspaceId: TARGET,
  handleId: HANDLE,
  ageMs: 60_000,
};
/** TARGET's own turn in INNER_TARGET, which TARGET's turn started (so it is newer). */
const INNER_TURN: RunningTurn = {
  ownerWorkspaceId: TARGET,
  workspaceId: INNER_TARGET,
  handleId: INNER_HANDLE,
  ageMs: 50_000,
};
/** OWNER's second turn, in a target of its own. */
const SIBLING_TURN: RunningTurn = {
  ownerWorkspaceId: OWNER,
  workspaceId: SIBLING_TARGET,
  handleId: SIBLING_HANDLE,
  ageMs: 50_000,
};

let tempDir: string | undefined;
let services: ServiceContainer | undefined;
const streams = new AbortController();
afterEach(async () => {
  streams.abort();
  mock.restore();
  if (services != null) {
    await services.dispose();
    await services.shutdown();
    services = undefined;
  }
  if (tempDir != null) fs.rmSync(tempDir, { recursive: true, force: true });
});

/**
 * The state the previous run left: OWNER, the targets its turns run in (each created by its
 * turn's owner), each turn's handle `running`, and each turn's prompt as its target's last row
 * (the stream was under way).
 */
async function previousRun(turns: readonly RunningTurn[], disposable: boolean) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegated-turn-restart-"));
  const projectPath = path.join(tempDir, "repo");
  const stores = createConfigStores(tempDir);
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  for (const turn of turns) {
    await fs.promises.mkdir(path.join(projectPath, turn.workspaceId), { recursive: true });
  }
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
        ...turns.map((turn) => ({
          id: turn.workspaceId,
          name: turn.workspaceId,
          path: path.join(projectPath, turn.workspaceId),
          runtimeConfig: { type: "local" as const },
          createdAt,
          creatorWorkspaceId: turn.ownerWorkspaceId,
        })),
      ],
    });
    return cfg;
  });
  for (const turn of turns) {
    const turnCreatedAt = new Date(Date.now() - turn.ageMs).toISOString();
    await new TaskHandleStore(stores.config).upsertWorkspaceTurn({
      kind: "workspace_turn",
      ownerWorkspaceId: turn.ownerWorkspaceId,
      workspaceId: turn.workspaceId,
      handleId: turn.handleId,
      turnId: "turn",
      status: "running",
      createdAt: turnCreatedAt,
      updatedAt: turnCreatedAt,
      createdWorkspace: true,
      disposableWorkspace: disposable,
      attentionPolicy: "notify_on_terminal",
    });
    const prompt = await new HistoryService(stores.config).appendToHistory(
      turn.workspaceId,
      createMuxMessage(`prompt-${turn.handleId}`, "user", "Check the API reference.", {
        muxMetadata: {
          type: "workspace-turn-task",
          taskHandleId: turn.handleId,
          ownerWorkspaceId: turn.ownerWorkspaceId,
          turnId: "turn",
        },
        retrySendOptions: { model: "anthropic:claude-sonnet-4-5", agentId: "exec" },
      })
    );
    expect(prompt.success).toBe(true);
  }
  return { stores, projectPath };
}

/** `workspace:handle` of a send or stream: the turn it runs in, or "uncorrelated". */
function correlationOf(workspaceId: string, muxMetadata: unknown): string {
  const metadata = muxMetadata as MuxMessageMetadata | undefined;
  const handle = metadata?.type === "workspace-turn-task" ? metadata.taskHandleId : null;
  return `${workspaceId}:${handle ?? "uncorrelated"}`;
}

/** Xum starts on that state, as the server and the desktop app do; returns what it did. */
async function restart(
  turns: readonly RunningTurn[],
  disposable: boolean,
  beforeStartup?: (manager: WorkspaceTurnManager) => void
) {
  const { stores, projectPath } = await previousRun(turns, disposable);
  services = new ServiceContainer(stores);
  beforeStartup?.(
    (
      services.taskService as unknown as { getWorkspaceTurnManager(): WorkspaceTurnManager }
    ).getWorkspaceTurnManager()
  );
  const targets = new Set(turns.map((turn) => turn.workspaceId));
  const turnStreams: string[] = [];
  spyOn(services.aiService, "streamMessage").mockImplementation((options) => {
    if (targets.has(options.workspaceId)) {
      turnStreams.push(correlationOf(options.workspaceId, options.muxMetadata));
    }
    return Promise.resolve(
      Ok(createStartedTurnHandle(streams.signal, `stream-${turnStreams.length}`))
    );
  });
  // Every send, so an owner wake (a send into the owner outside its own turn) shows.
  const sent: string[] = [];
  const send = services.workspaceService.sendMessage.bind(services.workspaceService);
  spyOn(services.workspaceService, "sendMessage").mockImplementation((...args) => {
    sent.push(correlationOf(args[0], args[2]?.muxMetadata));
    return send(...args);
  });
  const removed: string[] = [];
  const remove = services.workspaceService.remove.bind(services.workspaceService);
  // Recorded once the removal ends, so a removal that waits on something shows as none.
  spyOn(services.workspaceService, "remove").mockImplementation(async (...args) => {
    const result = await remove(...args);
    removed.push(args[0]);
    return result;
  });

  const container = services;
  const startup = container.initializeCore().then(() => container.runStartupHousekeeping());
  // Bounded, so startup that waits forever fails the row instead of hanging it.
  const startupSettled = await Promise.race([
    startup.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ]);
  // A turn that does not go on never streams: the outcome below says what happened instead.
  await waitForCondition(() => turnStreams.length >= turns.length, { timeoutMs: 10_000 }).catch(
    () => undefined
  );
  // Room for a second stream of a turn (a startup auto-retry the first one did not settle).
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const store = new TaskHandleStore(stores.config);
  const statuses: Record<string, string | undefined> = {};
  for (const turn of turns) {
    statuses[turn.handleId] = (
      await store.getWorkspaceTurn(turn.ownerWorkspaceId, turn.handleId)
    )?.status;
  }
  const kept = new Set(
    stores.config
      .loadConfigOrDefault()
      .projects.get(projectPath)
      ?.workspaces.map((workspace) => workspace.id)
  );
  return {
    store,
    /** Every stream and send so far, including later ones. */
    live: { turnStreams, sent },
    startupSettled,
    statuses,
    turnStreams: turnStreams.toSorted(),
    sent: sent.toSorted(),
    removed,
    targetsKept: [...targets].every((target) => kept.has(target)),
  };
}

test("a restart continues a disposable target's running turn on its handle, in one stream", async () => {
  expect(await restart([TURN], true)).toMatchObject({
    startupSettled: true,
    statuses: { [HANDLE]: "running" },
    turnStreams: [`${TARGET}:${HANDLE}`],
    sent: [`${TARGET}:${HANDLE}`],
    removed: [],
    targetsKept: true,
  });
}, 30_000);

// The store lists the turns oldest first (TaskHandleStore.scanAllWorkspaceTurns sorts by
// createdAt), so the restart reaches the outer turn before the inner one it waits on: deciding
// the outer turn reads the inner one as its target's active turn.
test("a restart continues a disposable target's turn and the turn that target runs in its own disposable target", async () => {
  expect(await restart([TURN, INNER_TURN], true)).toMatchObject({
    startupSettled: true,
    statuses: { [HANDLE]: "running", [INNER_HANDLE]: "running" },
    turnStreams: [`${TARGET}:${HANDLE}`, `${INNER_TARGET}:${INNER_HANDLE}`],
    sent: [`${TARGET}:${HANDLE}`, `${INNER_TARGET}:${INNER_HANDLE}`],
    removed: [],
    targetsKept: true,
  });
}, 40_000);

test("a restart continues an owner's two running turns, each in its disposable target", async () => {
  expect(await restart([TURN, SIBLING_TURN], true)).toMatchObject({
    startupSettled: true,
    statuses: { [HANDLE]: "running", [SIBLING_HANDLE]: "running" },
    turnStreams: [`${TARGET}:${HANDLE}`, `${SIBLING_TARGET}:${SIBLING_HANDLE}`],
    sent: [`${TARGET}:${HANDLE}`, `${SIBLING_TARGET}:${SIBLING_HANDLE}`],
    removed: [],
    targetsKept: true,
  });
}, 40_000);

// A target whose history read never answers (a FIFO chat.jsonl) must not hold the restart: its
// turn settles interrupted within the decision bound, and the next turn still goes on. The store
// lists the stalled turn first (it is older). When the read answers late, the decision that
// timed out neither sends into the settled turn nor changes its record.
test("a restart settles a turn whose target's history never answers and continues the next one", async () => {
  let answer = () => undefined as void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const outcome = await restart([TURN, SIBLING_TURN], true, (manager) => {
    manager.restartRedriveDecisionMs = 1_000;
    // The container's one HistoryService, which the manager and the workspace services share.
    const history = (manager as unknown as { historyService: HistoryService }).historyService;
    const read = history.getHistoryFromLatestBoundary.bind(history);
    spyOn(history, "getHistoryFromLatestBoundary").mockImplementation(async (...args) => {
      if (args[0] === TARGET) await answered;
      return await read(...args);
    });
  });
  const { store, live, turnStreams, ...seen } = outcome;
  expect({ ...seen, turnStreams: [...new Set(turnStreams)] }).toEqual({
    startupSettled: true,
    statuses: { [HANDLE]: "interrupted", [SIBLING_HANDLE]: "running" },
    // Which turns stream, not how often: the next turn is reached a bound late, after its
    // target's own startup auto-retry has armed, and that retry resumes the same turn again.
    turnStreams: [`${SIBLING_TARGET}:${SIBLING_HANDLE}`],
    sent: [`${OWNER}:uncorrelated`, `${SIBLING_TARGET}:${SIBLING_HANDLE}`],
    removed: [TARGET],
    targetsKept: false,
  });
  const settled = await store.getWorkspaceTurn(OWNER, HANDLE);
  answer();
  // The late decision has no signal to wait on: give it time to act, then look.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const intoTurn = `${TARGET}:${HANDLE}`;
  expect({
    record: await store.getWorkspaceTurn(OWNER, HANDLE),
    sendsIntoTurn: live.sent.filter((send) => send === intoTurn).length,
    streamsOfTurn: live.turnStreams.filter((stream) => stream === intoTurn).length,
  }).toEqual({ record: settled, sendsIntoTurn: 0, streamsOfTurn: 0 });
}, 60_000);

// Pinned, not changed by the disposable re-drive: the sweep settles a kept target's turn
// interrupted, and the target's own startup auto-retry streams its tail with the turn's
// correlation, which revives the handle.
test("a restart continues a kept target's running turn through the target's own auto-retry", async () => {
  expect(await restart([TURN], false)).toMatchObject({
    startupSettled: true,
    statuses: { [HANDLE]: "running" },
    turnStreams: [`${TARGET}:${HANDLE}`],
    sent: [],
    removed: [],
    targetsKept: true,
  });
}, 30_000);
