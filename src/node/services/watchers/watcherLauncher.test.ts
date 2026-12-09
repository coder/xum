import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { WorkspaceMetadata } from "@/common/types/workspace";
import {
  BackgroundProcessManager,
  SPAWN_REFUSED_WHILE_SEALED_ERROR,
} from "@/node/services/backgroundProcessManager";

import { WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";
import { watcherHostRefusal, WatcherLauncher, type WatcherLauncherDeps } from "./watcherLauncher";
import { WatcherReconciler } from "./watcherReconciler";
import { WatcherStore, type WatcherArmInput, type WatcherRecord } from "./watcherStore";

const WORKSPACE = "ws-launch";
const SECRET_VALUE = "s3cr3t-launch-value";

type SpawnArgs = Parameters<BackgroundProcessManager["spawn"]>;
type SpawnResult = Awaited<ReturnType<BackgroundProcessManager["spawn"]>>;

let root: string;
let projectPath: string;
let store: WatcherStore;

beforeEach(async () => {
  root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watcher-launcher-"));
  projectPath = path.join(root, "project");
  await fsPromises.mkdir(projectPath, { recursive: true });
  store = new WatcherStore({ sessionsDir: path.join(root, "sessions") });
});

afterEach(async () => {
  await fsPromises.rm(root, { recursive: true, force: true });
});

function metadata(): WorkspaceMetadata {
  return {
    id: WORKSPACE,
    name: "branch",
    projectPath,
    projectName: "project",
    runtimeConfig: { type: "local" },
  };
}

function launcherDeps(spawn: (...args: SpawnArgs) => Promise<SpawnResult>): WatcherLauncherDeps {
  return {
    store,
    processes: { spawn },
    sessionsDir: path.join(root, "sessions"),
    getWorkspace: () => Promise.resolve(metadata()),
    getProjectsConfig: () => new Map(),
    getSecrets: () => [{ key: "API_TOKEN", value: SECRET_VALUE }],
  };
}

/** A spawn that records each call and answers with `result`. */
function fakeSpawn(
  result: SpawnResult = { success: true, processId: "bash_1", outputDir: "/o", pid: 1 }
) {
  const calls: SpawnArgs[] = [];
  const spawn = (...args: SpawnArgs) => {
    calls.push(args);
    return Promise.resolve(result);
  };
  return { calls, spawn };
}

function armInput(overrides: Partial<WatcherArmInput["spec"]> = {}): WatcherArmInput {
  return {
    name: "ci",
    script: "echo hi",
    spec: {
      cwd: projectPath,
      monitor: { filter: "FAIL", filterExclude: true, cooldownMs: 250, wakeOnExit: true },
      wake: { context: "reset" },
      expiresAt: null,
      wakeCapPerDay: 24,
      ...overrides,
    },
  };
}

async function savedRecord(
  overrides: Partial<WatcherArmInput["spec"]> = {}
): Promise<WatcherRecord> {
  const input = armInput(overrides);
  const { record } = await store.upsert(
    WORKSPACE,
    input.name,
    {
      ...input.spec,
      createdAt: new Date(0).toISOString(),
    },
    { state: "active", nextRunAt: new Date(0).toISOString(), failures: 0 },
    input.script
  );
  return record;
}

describe("WatcherLauncher", () => {
  test("a watcher runs in the workspace's default sandbox, with the bash tool's env", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher(launcherDeps(spawn));

    const result = await launcher.launch(WORKSPACE, await savedRecord(), 3);

    expect(result).toEqual({ ok: true, processId: "bash_1", outputDir: "/o" });
    expect(calls).toHaveLength(1);
    const [, workspaceId, script, options] = calls[0];
    expect(workspaceId).toBe(WORKSPACE);
    expect(script.endsWith("echo hi")).toBe(true);
    expect(options.sandbox).toBeUndefined();
    expect(options.watcher).toEqual({ name: "ci", generation: 3 });
    expect(options.env?.API_TOKEN).toBe(SECRET_VALUE);
  });

  test("a watcher name with path separators never reaches the process record path", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher(launcherDeps(spawn));
    const record = { ...(await savedRecord()), name: "../other/ci" };

    await launcher.launch(WORKSPACE, record, 1);

    const options = calls[0][3];
    expect(options.displayName).not.toContain("/");
    expect(options.displayName).not.toBe("..");
    expect(options.watcher).toEqual({ name: "../other/ci", generation: 1 });
  });

  test("a kept-alive watcher streams through a monitor that never wakes on exit; a scheduled check has none", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher(launcherDeps(spawn));

    await launcher.launch(WORKSPACE, await savedRecord(), 1);
    await launcher.launch(WORKSPACE, await savedRecord({ everySecs: 60 }), 2);

    const keptAlive = calls[0][3].monitor;
    expect(keptAlive).toMatchObject({
      filter: "FAIL",
      exclude: true,
      cooldownMs: 250,
      matchLineMaxChars: WATCHER_FILTER_LINE_MAX_CHARS,
      wakeOnExit: false,
    });
    expect(keptAlive?.pattern.test("a FAIL line")).toBe(true);
    expect(calls[1][3].monitor).toBeUndefined();
  });

  test("a kept-alive watcher's monitor matches with RE2, so a backtracking filter stays fast", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher(launcherDeps(spawn));
    const record = await savedRecord();
    record.spec.monitor.filter = "^(a+)+$";
    record.spec.monitor.filterExclude = false;
    await launcher.launch(WORKSPACE, record, 1);

    const startedAt = performance.now();
    expect(calls[0][3].monitor?.pattern.test(`${"a".repeat(WATCHER_FILTER_LINE_MAX_CHARS)}!`)).toBe(
      false
    );
    expect(performance.now() - startedAt).toBeLessThan(100);

    record.spec.monitor.filter = "(a)\\1";
    expect(await launcher.launch(WORKSPACE, record, 2)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
  });

  test.each([
    { cause: "a sealed workspace", error: SPAWN_REFUSED_WHILE_SEALED_ERROR, reason: "refused" },
    { cause: "any other error", error: "spawn ENOENT", reason: undefined },
  ])("a spawn refused by $cause is a launch failure with that reason", async (row) => {
    const { spawn } = fakeSpawn({ success: false, error: row.error });
    const launcher = new WatcherLauncher(launcherDeps(spawn));

    const result = await launcher.launch(WORKSPACE, await savedRecord(), 1);

    expect(result).toEqual({
      ok: false,
      error: row.error,
      ...(row.reason != null ? { reason: row.reason } : {}),
    });
  });

  test("a watcher whose script file is gone fails as script-missing without spawning", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher(launcherDeps(spawn));
    const record = await savedRecord();
    await store.removeScript(WORKSPACE, record.spec);

    const result = await launcher.launch(WORKSPACE, record, 1);

    expect(result).toMatchObject({ ok: false, reason: "script-missing" });
    expect(calls).toEqual([]);
  });

  test("a multi-project workspace launches nothing, with the reason the bash tool gives", async () => {
    const { calls, spawn } = fakeSpawn();
    const launcher = new WatcherLauncher({
      ...launcherDeps(spawn),
      getWorkspace: () =>
        Promise.resolve({
          ...metadata(),
          projects: [
            { projectPath, projectName: "project" },
            { projectPath: path.join(root, "other"), projectName: "other" },
          ],
        }),
    });

    const result = await launcher.launch(WORKSPACE, await savedRecord(), 1);

    expect(result).toMatchObject({ ok: false, reason: "unsupported-host" });
    expect(result.ok ? null : result.error).toBe(watcherHostRefusal({ location: "local" }, 2));
    expect(calls).toEqual([]);
  });

  test("a launch that throws is a failed launch, not a thrown error", async () => {
    const { spawn } = fakeSpawn();
    const launcher = new WatcherLauncher({
      ...launcherDeps(spawn),
      getWorkspace: () => Promise.reject(new Error("config unreadable")),
    });

    expect(await launcher.launch(WORKSPACE, await savedRecord(), 1)).toEqual({
      ok: false,
      error: "config unreadable",
    });
  });

  test("a running watcher gets its secrets in its env, and watchers.json never holds them", async () => {
    const manager = new BackgroundProcessManager(path.join(root, "bg"));
    const reconciler = new WatcherReconciler({
      store,
      processes: manager,
      launcher: new WatcherLauncher(launcherDeps(manager.spawn.bind(manager))),
      workspaceState: () => "active",
      deliveredWakes: () => Promise.resolve([]),
      deliverWake: () => Promise.resolve("deferred"),
    });
    await reconciler.start();
    try {
      await reconciler.arm(WORKSPACE, {
        ...armInput(),
        script: 'echo "token=$API_TOKEN"; sleep 30',
      });
      const record = (await store.read(WORKSPACE)).watchers[0];
      const outputDir = record.status.run?.outputDir;
      expect(outputDir).toBeDefined();
      const outputLog = path.join(outputDir!, "output.log");
      for (let attempt = 0; attempt < 200; attempt++) {
        const output = await fsPromises.readFile(outputLog, "utf8").catch(() => "");
        if (output.includes(`token=${SECRET_VALUE}`)) break;
        await Bun.sleep(10);
      }
      expect(await fsPromises.readFile(outputLog, "utf8")).toContain(`token=${SECRET_VALUE}`);

      const saved = await fsPromises.readFile(
        path.join(root, "sessions", WORKSPACE, "watchers.json"),
        "utf8"
      );
      expect(saved).toContain('"name": "ci"');
      expect(saved).not.toContain(SECRET_VALUE);
      expect(saved).not.toContain("API_TOKEN");
    } finally {
      reconciler.dispose();
      await manager.terminateAll();
    }
  });
});
