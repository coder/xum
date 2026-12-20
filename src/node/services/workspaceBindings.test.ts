import assert from "node:assert/strict";
import { withProjectRegistrationFileLock } from "@/node/config/projectRegistrationLock";
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseWorkspaceBinding } from "@/common/workspaceBinding";
import { WorkspaceBindings } from "./workspaceBindings";
import {
  createWorkspaceServiceHarness,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

const id = "auth-fixture";
const endpoint = "http://127.0.0.1:1234";
const minute = 60_000;

// Never hand the file contents to the test reporter, even on a schema failure.
function readBinding(file: string) {
  try {
    return parseWorkspaceBinding(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Missing or malformed workspace binding");
  }
}

describe("workspace CLI bindings", () => {
  let harness: WorkspaceServiceHarness;
  let owner: WorkspaceBindings;
  let projectPath: string;
  function addWorkspace() {
    return harness.config.addWorkspace(projectPath, {
      id,
      name: id,
      projectName: "project",
      projectPath,
      runtimeConfig: { type: "local" },
      namedWorkspacePath: projectPath,
      createdAt: "2025-01-01T00:00:00.000Z",
    });
  }
  async function launch() {
    const env = await owner.envFor(id);
    expect(Object.keys(env).sort()).toEqual([
      "XUM_SERVER_AUTH_TOKEN_FILE",
      "XUM_WORKSPACE_ID",
      "XUM_WORKSPACE_ROOT",
    ]);
    return env.XUM_SERVER_AUTH_TOKEN_FILE;
  }
  async function connect(file: string) {
    const access = await owner.authenticate(readBinding(file).token);
    if (!access) throw new Error("Expected an active binding");
    return access;
  }
  beforeEach(async () => {
    harness = await createWorkspaceServiceHarness();
    projectPath = path.join(harness.rootDir, "project");
    await addWorkspace();
    owner = new WorkspaceBindings(harness.config);
    await owner.setEndpoint(endpoint);
  });
  afterEach(async () => {
    setSystemTime();
    await owner.stop();
    await harness.cleanup();
  });

  it("issues one private file per generation and rejects altered or foreign proofs", async () => {
    const [file, again] = await Promise.all([launch(), launch()]);
    expect(again).toBe(file);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
    const binding = readBinding(file);
    const access = await connect(file);
    expect(access.origin).toEqual({
      kind: "workspace",
      workspaceId: id,
      generation: binding.generation,
    });
    access.dispose();
    expect(Boolean(await owner.authenticate(binding.token + "x"))).toBe(false);
    await using other = await createWorkspaceServiceHarness();
    const foreign = new WorkspaceBindings(other.config);
    try {
      await foreign.setEndpoint(endpoint);
      expect(Boolean(await foreign.authenticate(binding.token))).toBe(false);
    } finally {
      await foreign.stop();
    }
  });

  it("retires idle readers on archive and never revives them on a metadata write or first restore launch", async () => {
    const file = await launch();
    const binding = readBinding(file);
    const access = await connect(file);
    await addWorkspace();
    access.assertActive();
    expect((await harness.service.archive(id)).success).toBe(true);
    expect(access.signal.aborted).toBe(true);
    expect(access.assertActive).toThrow();
    await owner.refresh();
    expect(existsSync(file)).toBe(false);
    await addWorkspace();
    await assert.rejects(launch());
    expect((await harness.service.unarchive(id)).success).toBe(true);
    const next = await launch();
    expect(next).not.toBe(file);
    expect(readBinding(next).generation).not.toBe(binding.generation);
    expect(Boolean(await owner.authenticate(binding.token))).toBe(false);
    (await connect(next)).dispose();
    expect(existsSync(file)).toBe(false);
  });

  it("retires a removed workspace even if its ID is reused", async () => {
    const file = await launch();
    const access = await connect(file);
    await harness.config.removeWorkspace(id);
    expect(access.signal.aborted).toBe(true);
    await owner.refresh();
    expect(existsSync(file)).toBe(false);
    await addWorkspace();
    expect(await launch()).not.toBe(file);
  });

  it("allows just one writer; rebind and restart reconcile before the next launch", async () => {
    const file = await launch();
    const old = readBinding(file);
    const access = await connect(file);
    const next = new WorkspaceBindings(harness.config);
    await assert.rejects(next.setEndpoint(endpoint));
    expect(readBinding(file).instanceId).toBe(owner.instanceId);
    const changed = "http://127.0.0.1:4321";
    await owner.setEndpoint(changed);
    expect(readBinding(file).baseUrl).toBe(changed);
    await owner.stop();
    expect(access.signal.aborted).toBe(true);
    owner = next;
    await owner.setEndpoint(endpoint);
    expect(readBinding(file).instanceId).toBe(owner.instanceId);
    expect(Boolean(await owner.authenticate(old.token))).toBe(false);
    expect((await connect(file)).origin.generation).toBe(old.generation);
  });

  it("refreshes at 80% and rejects the copied proof at exact expiry", async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    setSystemTime(start);
    const file = await launch();
    const original = readBinding(file);
    const access = await connect(file);
    expect(access.expiresAt).toBe(start + 60 * minute);
    const inode = statSync(file).ino;
    setSystemTime(start + 47 * minute);
    await owner.refresh();
    expect(statSync(file).ino).toBe(inode);
    setSystemTime(start + 48 * minute);
    await owner.refresh();
    expect(statSync(file).ino).not.toBe(inode);
    access.assertActive();
    const renewed = await connect(file);
    expect(renewed.expiresAt).toBe(start + 108 * minute);
    setSystemTime(start + 60 * minute);
    expect(Boolean(await owner.authenticate(original.token))).toBe(false);
    expect(access.assertActive).toThrow();
    renewed.assertActive();
    renewed.dispose();
    (await connect(file)).dispose();
  });

  it("reconciles an expired binding and idle readers immediately on wake", async () => {
    const file = await launch();
    const reader = await connect(file);
    setSystemTime(Date.now() + 65 * minute);
    await owner.refresh();
    expect(reader.signal.aborted).toBe(true);
    (await connect(file)).dispose();
  });

  it("never publishes a refresh behind a pending removal", async () => {
    const file = await launch();
    const reader = await connect(file);
    setSystemTime(Date.now() + 50 * minute);
    let refreshing: Promise<void> | undefined;
    await withProjectRegistrationFileLock(harness.rootDir, async (lock) => {
      refreshing = owner.refresh();
      await harness.config.editConfig(
        (config) => {
          config.projects.delete(projectPath);
          return config;
        },
        { withinRegistrationLock: lock }
      );
    });
    await refreshing;
    expect(reader.signal.aborted).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("does not restore a retired binding from an older config snapshot", async () => {
    const file = await launch();
    const snapshot = harness.config.loadConfigOrDefault();
    await harness.config.removeWorkspace(id);
    await harness.config.editConfig(() => snapshot);
    const next = await launch();
    expect(next).not.toBe(file);
    expect(existsSync(file)).toBe(false);
    (await connect(next)).dispose();
  });

  it("retires a missing publication on restart even if its config row was restored", async () => {
    const file = await launch();
    const snapshot = harness.config.loadConfigOrDefault();
    await harness.config.removeWorkspace(id);
    await owner.stop();
    expect(existsSync(file)).toBe(false);
    await harness.config.editConfig(() => snapshot);
    owner = new WorkspaceBindings(harness.config);
    await owner.setEndpoint(endpoint);
    const next = await launch();
    expect(next).not.toBe(file);
    expect(existsSync(file)).toBe(false);
    (await connect(next)).dispose();
  });

  it("revokes a multi-project reader when another project's sandbox turns on", async () => {
    const other = path.join(harness.rootDir, "other");
    await harness.config.editConfig((config) => {
      const workspace = config.projects.get(projectPath)?.workspaces.find((row) => row.id === id);
      assert(workspace);
      config.projects.set(other, { workspaces: [] });
      workspace.projects = [{ projectPath: other, projectName: "other" }];
      return config;
    });
    const file = await launch();
    const reader = await connect(file);
    await harness.config.updateProjectAgentSandbox(other, { enabled: true });
    expect(reader.signal.aborted).toBe(true);
    await assert.rejects(launch());
    await harness.config.updateProjectAgentSandbox(other, { enabled: false });
    expect(await launch()).not.toBe(file);
  });

  it("aborts a quiet reader on expiry without waiting for an event", async () => {
    const file = await launch();
    const clock = vi as typeof vi & { advanceTimersByTime(ms: number): void };
    vi.useFakeTimers();
    try {
      const access = await connect(file);
      clock.advanceTimersByTime(60 * minute);
      expect(access.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks remote runtimes, missing rows and any sandboxed project", async () => {
    await assert.rejects(owner.envFor("missing"));
    const file = await launch();
    const reader = await connect(file);
    await harness.config.updateProjectAgentSandbox(projectPath, { enabled: true });
    expect(reader.signal.aborted).toBe(true);
    await assert.rejects(launch());
    await harness.config.updateProjectAgentSandbox(projectPath, { enabled: false });
    expect(await launch()).not.toBe(file);
    await harness.config.updateWorkspaceMetadata(id, {
      runtimeConfig: { type: "ssh", host: "remote.invalid", srcBaseDir: "/src" },
    });
    await assert.rejects(launch());
  });
});
