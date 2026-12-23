import { describe, expect, test } from "bun:test";
import * as fsPromises from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Config } from "@/node/config";
import { Err, Ok } from "@/common/types/result";
import { HistoryService } from "./historyService";
import type { SessionTimingService } from "./sessionTimingService";
import type { SessionUsageService } from "./sessionUsageService";
import { createTaskServiceStack, saveWorkspaces } from "./taskService.testHarness";
import type { TaskService } from "./taskService";
import type { WorkspaceHost } from "./taskWorkspaceSeam";
import type { WorkspaceService } from "./workspaceService";
import {
  createMockAIService,
  createWorkspaceServiceForTest,
  createWorkspaceServiceHarness,
} from "./workspaceService.testHarness";
import type { MutexMap } from "@/node/utils/concurrency/mutexMap";

/**
 * G created B and B created C, each with task(kind: "workspace"). Removing C rolls its usage into
 * B, and removing B rolls B's (C's included) into G, so G ends at G + B + C whichever removal
 * lands first. These removals overlap: each test pauses C's removal at its usage read and lets
 * B's removal run meanwhile. Deterministic: every step waits on an explicit signal.
 */

const MODEL = "anthropic:claude-opus-5-5";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Ledgers keyed by workspace, with rollUpUsageIntoParent's guards: no creator, no rollup. */
function usageLedgers(configRef: { current?: Config }, pauseUsageReadOf: string) {
  const cost: Record<string, number> = { G: 1, B: 10, C: 100 };
  const rolledUpFrom: Record<string, Set<string>> = {};
  const reached = deferred();
  const release = deferred();
  const service = {
    onUsageChanged: () => undefined,
    getSessionUsage: async (id: string) => {
      if (id === pauseUsageReadOf) {
        reached.resolve();
        await release.promise;
      }
      return { byModel: { [MODEL]: { input: { tokens: 1, cost_usd: cost[id] ?? 0 } } } };
    },
    rollUpUsageIntoParent: (parent: string, child: string) => {
      if (configRef.current?.findWorkspace(parent) == null) {
        return Promise.resolve({ didRollUp: false });
      }
      const from = (rolledUpFrom[parent] ??= new Set());
      if (from.has(child)) return Promise.resolve({ didRollUp: false });
      from.add(child);
      cost[parent] = (cost[parent] ?? 0) + (cost[child] ?? 0);
      return Promise.resolve({ didRollUp: true });
    },
  } as unknown as SessionUsageService;
  return { service, cost, reached: reached.promise, release: () => release.resolve() };
}

const timing = {
  waitForIdle: () => Promise.resolve(),
  rollUpTimingIntoParent: () => Promise.resolve(),
} as unknown as SessionTimingService;

/**
 * With `sharedCheckout`, B and C work in G's checkout (isolation "none", #8695): C borrows it
 * through B, so B lends it while C exists and its removal refuses until C is gone.
 */
async function saveChain(
  config: Config,
  projectDir: string,
  sharedCheckout = false
): Promise<void> {
  const shared = sharedCheckout ? { taskIsolation: "none" as const } : {};
  await saveWorkspaces(config, projectDir, [
    { path: projectDir, id: "G", name: "G" },
    { path: projectDir, id: "B", name: "B", creatorWorkspaceId: "G", ...shared },
    { path: projectDir, id: "C", name: "C", creatorWorkspaceId: "B", ...shared },
  ]);
}

function connect(workspaceService: WorkspaceService, config: Config): TaskService {
  const { taskService } = createTaskServiceStack(config, {
    workspaceService: workspaceService as unknown as WorkspaceHost,
  });
  workspaceService.setAgentTaskIntegration(taskService);
  return taskService;
}

describe("overlapping removals in a chain of created workspaces", () => {
  // In a shared checkout B lends it to C, so B's lent-checkout refusal (#8695) must run inside
  // the same lock, after C's removal: run any earlier and it refuses B for a C that is leaving.
  test.each([
    ["their own checkouts", false],
    ["G's checkout", true],
  ])(
    "in one backend, in %s, they run one at a time, and G keeps every workspace's usage",
    async (_, sharedCheckout) => {
      const projectDir = await fsPromises.mkdtemp(path.join(tmpdir(), "mux-remove-overlap-"));
      // The ledgers read the config the harness creates with them.
      const configRef: { current?: Config } = {};
      const ledgers = usageLedgers(configRef, "C");
      await using harness = await createWorkspaceServiceHarness({
        sessionUsageService: ledgers.service,
        sessionTimingService: timing,
      });
      configRef.current = harness.config;
      const taskService = connect(harness.service, harness.config);
      await saveChain(harness.config, projectDir, sharedCheckout);

      // Signals when a removal would wait on a task-tree lock that another one holds.
      const locks = (taskService as unknown as { workspaceTreeLifecycleLocks: MutexMap<string> })
        .workspaceTreeLifecycleLocks;
      const held = (locks as unknown as { locks: Map<string, unknown> }).locks;
      const blocked = deferred();
      const withLock = locks.withLock.bind(locks);
      locks.withLock = (key, operation) => {
        if (held.has(key)) blocked.resolve();
        return withLock(key, operation);
      };
      const removed: string[] = [];
      const removeWorkspace = harness.config.removeWorkspace.bind(harness.config);
      harness.config.removeWorkspace = async (id, options) => {
        const moved = await removeWorkspace(id, options);
        removed.push(id);
        return moved;
      };

      const removingC = harness.service.remove("C");
      await ledgers.reached;
      const removingB = harness.service.remove("B");
      // C resumes once B waits for C's lock, or (without that lock) once B is already removed.
      await Promise.race([blocked.promise, removingB]);
      ledgers.release();

      expect((await removingC).success).toBe(true);
      expect((await removingB).success).toBe(true);
      expect(removed).toEqual(["C", "B"]);
      expect(ledgers.cost.G).toBe(111);
      await fsPromises.rm(projectDir, { recursive: true, force: true });
    }
  );

  test("in G's checkout, B refuses while C borrows it, and each usage still reaches G", async () => {
    const projectDir = await fsPromises.mkdtemp(path.join(tmpdir(), "mux-remove-overlap-"));
    const configRef: { current?: Config } = {};
    // No removal waits here: the ledger pauses a workspace that none of them removes.
    const ledgers = usageLedgers(configRef, "none");
    await using harness = await createWorkspaceServiceHarness({
      sessionUsageService: ledgers.service,
      sessionTimingService: timing,
    });
    configRef.current = harness.config;
    connect(harness.service, harness.config);
    await saveChain(harness.config, projectDir, true);
    const ids = () =>
      [...harness.config.loadConfigOrDefault().projects.values()]
        .flatMap((project) => project.workspaces)
        .map((workspace) => workspace.id);

    expect((await harness.service.remove("B", true)).success).toBe(false);
    expect(ids()).toEqual(["G", "B", "C"]);
    expect(ledgers.cost).toEqual({ G: 1, B: 10, C: 100 });

    expect((await harness.service.remove("C")).success).toBe(true);
    expect(ledgers.cost.B).toBe(110);
    expect((await harness.service.remove("B")).success).toBe(true);
    expect(ids()).toEqual(["G"]);
    expect(ledgers.cost.G).toBe(111);
    await fsPromises.rm(projectDir, { recursive: true, force: true });
  });

  test("across two backends, C's usage reaches the creator that is still there", async () => {
    const projectDir = await fsPromises.mkdtemp(path.join(tmpdir(), "mux-remove-overlap-"));
    // The ledgers read the config the harness creates with them.
    const configRef: { current?: Config } = {};
    const ledgers = usageLedgers(configRef, "C");
    await using harness = await createWorkspaceServiceHarness({
      sessionUsageService: ledgers.service,
      sessionTimingService: timing,
    });
    configRef.current = harness.config;
    connect(harness.service, harness.config);
    await saveChain(harness.config, projectDir);
    // Another backend on the same root: its own locks, the same config and ledgers.
    const otherConfig = new Config(harness.rootDir);
    const other = createWorkspaceServiceForTest({
      config: otherConfig,
      historyService: new HistoryService(otherConfig),
      aiService: createMockAIService({
        getWorkspaceMetadata: async (workspaceId: string) => {
          const metadata = await otherConfig.getWorkspaceMetadataById(workspaceId);
          return metadata ? Ok(metadata) : Err(`Workspace metadata not found for ${workspaceId}`);
        },
      }),
      sessionUsageService: ledgers.service,
      sessionTimingService: timing,
    });
    connect(other, otherConfig);

    const removingC = harness.service.remove("C");
    await ledgers.reached;
    // The other backend removes B while C's removal waits at its usage read.
    expect((await other.remove("B")).success).toBe(true);
    ledgers.release();

    expect((await removingC).success).toBe(true);
    // B was gone, so C's usage went to C's creator at that time: G.
    expect(ledgers.cost.G).toBe(111);
    await fsPromises.rm(projectDir, { recursive: true, force: true });
  });
});
