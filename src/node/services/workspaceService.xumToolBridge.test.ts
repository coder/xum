// The `xum tool` bridge tokens of a workspace end only on a user Stop (and for the descendants
// that Stop stops), on Terminate of the call's process in the background-processes banner, and
// when the workspace stops. Driven through the real WorkspaceService entry points with a real
// bridge: a token is live when its bridge request is answered.
import * as fs from "fs/promises";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { XUM_TOOL_TOKEN_ENV, XUM_TOOL_URL_ENV } from "@/common/constants/xumToolBridge";
import { Ok } from "@/common/types/result";
import type { Config } from "@/node/config";
import { LocalRuntime } from "@/node/runtime/LocalRuntime";
import type { AgentSession } from "./agentSession";
import { createAgentSessionAIServiceFake } from "./agentSession.testHarness";
import type { AIService } from "./aiService";
import { BackgroundProcessManager } from "./backgroundProcessManager";
import type { HistoryService } from "./historyService";
import { StreamManager } from "./streamManager";
import { makeAgentTaskIntegrationFake } from "./taskWorkspaceSeam.testUtils";
import { createTestHistoryService } from "./testHistoryService";
import type { WorkspaceService } from "./workspaceService";
import { createWorkspaceServiceForTest } from "./workspaceService.testHarness";
import { watcherRunMonitor } from "./watchers/watcherFilter";
import {
  XumToolBridgeService,
  type BashCallBridgeGrant,
} from "./xumToolBridge/xumToolBridgeService";

/** What the renderer's stopStream, `xum acp` cancel and `xum run`'s budget stop send. */
const USER_STOP = { retireBashMonitorAttention: true } as const;
const PARENT = "bridge-parent";
const CHILD = "bridge-child";
const OTHER = "bridge-other";

describe("WorkspaceService revokes xum tool bridge tokens", () => {
  let config: Config;
  let historyService: HistoryService;
  let cleanup: () => Promise<void>;
  let service: WorkspaceService;
  let bridge: XumToolBridgeService;
  let manager: BackgroundProcessManager;
  let projectPath: string;
  const sessions: AgentSession[] = [];

  beforeEach(async () => {
    ({ config, historyService, cleanup } = await createTestHistoryService());
    projectPath = path.join(config.rootDir, "project");
    await fs.mkdir(projectPath, { recursive: true });
    for (const id of [PARENT, CHILD, OTHER]) {
      await config.addWorkspace(projectPath, {
        id,
        name: id,
        projectName: "project",
        projectPath,
        runtimeConfig: { type: "local" },
      });
    }
    const ai = createAgentSessionAIServiceFake();
    const streamManager = new StreamManager(historyService, undefined, undefined, (event) => {
      ai.emit(event.type, event);
    });
    manager = new BackgroundProcessManager(path.join(config.rootDir, "bg"));
    service = createWorkspaceServiceForTest({
      config,
      historyService,
      aiService: ai as unknown as AIService,
      streamManager,
      backgroundProcessManager: manager,
    });
    // The Stop cascade stops CHILD, a sub-agent of PARENT.
    service.setAgentTaskIntegration(
      makeAgentTaskIntegrationFake({
        terminateAllDescendantAgentTasks: (workspaceId, options) => {
          if (workspaceId !== PARENT) return Promise.resolve([]);
          options?.retireBashMonitorAttention?.(CHILD);
          return Promise.resolve([CHILD]);
        },
      })
    );
    bridge = new XumToolBridgeService({
      xumHome: path.join(config.rootDir, "home"),
      cliLaunch: { execPath: process.execPath, entry: "/xum/dist/cli/index.js", electron: false },
    });
    service.setXumToolBridge(bridge);
    for (const id of [PARENT, CHILD, OTHER]) sessions.push(service.getOrCreateSession(id));
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) await session.dispose();
    await manager.terminateAll();
    await bridge.stop();
    await cleanup();
  });

  async function grant(workspaceId: string, toolCallId = "call"): Promise<BashCallBridgeGrant> {
    const granted = await bridge
      .forTurn({ workspaceId, messageId: "m", agentId: "exec" })
      .bash.openCall(toolCallId);
    if (granted === null) throw new Error("expected a bridge grant");
    return granted;
  }

  async function live(granted: BashCallBridgeGrant): Promise<boolean> {
    const response = await fetch(`${granted.env[XUM_TOOL_URL_ENV]}/whoami`, {
      method: "POST",
      headers: { authorization: `Bearer ${granted.env[XUM_TOOL_TOKEN_ENV]}` },
      body: "{}",
    });
    return response.status === 200;
  }

  test("a user Stop ends the workspace's tokens and those of the descendants it stops", async () => {
    const [parent, child, other] = [await grant(PARENT), await grant(CHILD), await grant(OTHER)];
    expect(await service.interruptStream(PARENT, USER_STOP)).toEqual(Ok(undefined));
    expect([await live(parent), await live(child), await live(other)]).toEqual([
      false,
      false,
      true,
    ]);
  });

  // Goal promotion (no options), send-now, ACP disconnect and soft interrupts.
  test.each([
    ["no options", undefined],
    ["send-now", { sendQueuedImmediately: true }],
    ["ACP disconnect", { abandonPartial: true }],
    ["soft", { soft: true }],
  ] as const)("an interrupt that is not a user Stop keeps every token (%s)", async (_, options) => {
    const [parent, child] = [await grant(PARENT), await grant(CHILD)];
    await service.interruptStream(PARENT, options);
    expect([await live(parent), await live(child)]).toEqual([true, true]);
  });

  test("Terminate in the banner ends only the token of that process's call", async () => {
    const terminated = await grant(PARENT, "call-bg");
    const kept = await grant(PARENT, "call-fg");
    const spawned = await manager.spawn(new LocalRuntime(projectPath), PARENT, "sleep 30", {
      cwd: projectPath,
      displayName: "sleeper",
    });
    if (!spawned.success) throw new Error(spawned.error);
    terminated.bindProcess(spawned.processId);

    expect(await service.terminateBackgroundProcess(PARENT, spawned.processId)).toEqual(
      Ok(undefined)
    );
    expect([await live(terminated), await live(kept)]).toEqual([false, true]);
  });

  test("Terminate in the banner on a durable watcher's run ends the watcher", async () => {
    const monitor = watcherRunMonitor("FAIL", false, {
      name: "ci",
      script: "sleep 30",
      context: "reset",
      cooldownMs: 0,
      failures: 0,
    });
    if ("error" in monitor) throw new Error(monitor.error);
    const spawned = await manager.spawn(new LocalRuntime(projectPath), PARENT, "sleep 30", {
      cwd: projectPath,
      displayName: "ci",
      monitor,
    });
    if (!spawned.success) throw new Error(spawned.error);
    expect((await service.durableWatchers.list(PARENT)).map((watcher) => watcher.name)).toEqual([
      "ci",
    ]);

    expect(await service.terminateBackgroundProcess(PARENT, spawned.processId)).toEqual(
      Ok(undefined)
    );
    await service.durableWatchers.reconcile(PARENT);

    expect(await service.durableWatchers.list(PARENT)).toEqual([]);
    expect((await manager.list(PARENT)).filter((proc) => proc.status === "running")).toEqual([]);
  });

  test("archiving a workspace ends its tokens", async () => {
    const [parent, other] = [await grant(PARENT), await grant(OTHER)];
    expect((await service.archive(PARENT)).success).toBe(true);
    expect([await live(parent), await live(other)]).toEqual([false, true]);
  });

  test("removing a workspace ends its tokens", async () => {
    const [parent, other] = [await grant(PARENT), await grant(OTHER)];
    expect((await service.remove(PARENT)).success).toBe(true);
    expect([await live(parent), await live(other)]).toEqual([false, true]);
  });
});
