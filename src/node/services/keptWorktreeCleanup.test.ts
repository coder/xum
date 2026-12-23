import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { shellQuote } from "@/common/utils/shell";
import { SecretsStore } from "@/node/config";
import { WorktreeRuntime } from "@/node/runtime/WorktreeRuntime";
import {
  decideKeptWorktreeCleanup,
  verifyCleanupCheckoutOwnership,
  type CleanupCandidateMetadata,
  KeptWorktreeCleanupRunner,
} from "./keptWorktreeCleanup";
import { createTestProject } from "./taskService.testHarness";
import { createTestHistoryService } from "./testHistoryService";

const workspaceId = "cleanup-workspace";
const workspaceName = "cleanup-branch";

describe("decideKeptWorktreeCleanup", () => {
  test("accepts a managed worktree workspace", () => {
    const metadata: CleanupCandidateMetadata = {
      id: workspaceId,
      name: workspaceName,
      projectName: "repo",
      projectPath: "/tmp/repo",
      runtimeConfig: { type: "worktree", srcBaseDir: "/tmp/src" },
      namedWorkspacePath: "/tmp/src/_workspaces/cleanup-branch",
    };
    expect(decideKeptWorktreeCleanup(metadata)).toEqual({ eligible: true });
  });

  test.each([
    ["scratch", { kind: "scratch" as const }],
    ["shared-checkout task", { taskIsolation: "none" as const }],
    ["non-worktree runtime", { runtimeConfig: { type: "local" } }],
    ["transcript-only entry", { transcriptOnly: true }],
    [
      "multi-project workspace",
      {
        projects: [
          { projectPath: "/a", projectName: "a" },
          { projectPath: "/b", projectName: "b" },
        ],
      },
    ],
    ["missing checkout path", { namedWorkspacePath: undefined }],
  ] as const)("refuses a %s", (_label, overrides) => {
    const metadata = {
      id: workspaceId,
      name: workspaceName,
      projectName: "repo",
      projectPath: "/tmp/repo",
      runtimeConfig: { type: "worktree", srcBaseDir: "/tmp/src" },
      namedWorkspacePath: "/tmp/src/_workspaces/cleanup-branch",
      ...overrides,
    } as unknown as WorkspaceMetadata;
    const decision = decideKeptWorktreeCleanup(metadata);
    expect(decision.eligible).toBe(false);
    if (!decision.eligible) {
      // The reason reaches the user through the manual cleanup action.
      expect(decision.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("KeptWorktreeCleanupRunner", () => {
  let tempDir: string;
  let cleanup: () => Promise<void>;
  let projectPath: string;
  let workspacePath: string;
  let markerPath: string;
  let secretsStore: SecretsStore;
  let config: Awaited<ReturnType<typeof createTestHistoryService>>["config"];

  beforeEach(async () => {
    const harness = await createTestHistoryService();
    tempDir = harness.tempDir;
    cleanup = harness.cleanup;
    config = harness.config;
    projectPath = await createTestProject(tempDir);
    workspacePath = new WorktreeRuntime(harness.config.srcDir).getWorkspacePath(
      projectPath,
      workspaceName
    );
    await fs.mkdir(path.dirname(workspacePath), { recursive: true });
    execFileSync("git", ["worktree", "add", "-b", workspaceName, workspacePath], {
      cwd: projectPath,
      stdio: "ignore",
    });
    markerPath = path.join(tempDir, "cleanup-output");
    await harness.config.editConfig((config) => {
      config.projects.set(projectPath, {
        trusted: true,
        workspaces: [
          {
            id: workspaceId,
            name: workspaceName,
            path: workspacePath,
            runtimeConfig: { type: "worktree", srcBaseDir: harness.config.srcDir },
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });
      return config;
    });
    secretsStore = new SecretsStore(tempDir);
  });

  afterEach(async () => {
    await cleanup();
  });

  async function writeCleanupHook(script: string, mode = 0o755): Promise<void> {
    const hookPath = path.join(workspacePath, ".xum/cleanup");
    await fs.mkdir(path.dirname(hookPath), { recursive: true });
    await fs.writeFile(hookPath, `#!/usr/bin/env bash\n${script}\n`, { mode });
  }

  async function markerExists(): Promise<boolean> {
    return fs
      .access(markerPath)
      .then(() => true)
      .catch(() => false);
  }

  async function getMetadata(): Promise<WorkspaceMetadata> {
    const loaded = await config.getWorkspaceMetadataById(workspaceId);
    if (!loaded) throw new Error("Missing workspace fixture");
    return loaded;
  }

  test("probe finds an executable hook without running it", async () => {
    await writeCleanupHook(`printf 'ran\\n' >> ${shellQuote(markerPath)}`);
    const runner = new KeptWorktreeCleanupRunner(config, secretsStore);
    const metadata = await getMetadata();
    const result = await runner.probe(metadata);
    expect(result.ranProjects).toEqual([projectPath]);
    expect(await markerExists()).toBe(false);
  });

  test("probe and run report nothing without an executable hook", async () => {
    await writeCleanupHook(`printf 'ran\\n' >> ${shellQuote(markerPath)}`, 0o644);
    const runner = new KeptWorktreeCleanupRunner(config, secretsStore);
    const metadata = await getMetadata();
    expect((await runner.probe(metadata)).ranProjects).toEqual([]);
    expect((await runner.run(metadata)).ranProjects).toEqual([]);
    expect(await markerExists()).toBe(false);
  });

  test("accepts an aliased source base but refuses a substituted checkout below it", async () => {
    const alias = path.join(tempDir, "source-alias");
    await fs.symlink(config.srcDir, alias, "dir");
    const checkout = path.join(alias, path.relative(config.srcDir, workspacePath));
    const metadata: CleanupCandidateMetadata = {
      ...(await getMetadata()),
      runtimeConfig: { type: "worktree", srcBaseDir: alias },
      namedWorkspacePath: checkout,
    };
    expect(await verifyCleanupCheckoutOwnership(metadata)).toEqual({
      success: true,
      data: undefined,
    });
    await fs.rename(workspacePath, `${workspacePath}-moved`);
    await fs.symlink(`${workspacePath}-moved`, workspacePath, "dir");
    expect((await verifyCleanupCheckoutOwnership(metadata)).success).toBe(false);
  });

  test.each([".xum", ".xum/cleanup"])(
    "does not probe or execute through a substituted %s",
    async (relative) => {
      await writeCleanupHook(`touch ${shellQuote(markerPath)}`);
      const runner = new KeptWorktreeCleanupRunner(config, secretsStore);
      const metadata = await getMetadata();
      expect((await runner.probe(metadata)).ranProjects).toEqual([projectPath]);
      const original = path.join(workspacePath, relative);
      const outside = path.join(tempDir, "outside");
      await fs.rename(original, outside);
      await fs.symlink(outside, original);
      expect((await runner.run(metadata)).ranProjects).toEqual([]);
      expect(await markerExists()).toBe(false);
      expect((await runner.probe(metadata)).ranProjects).toEqual([]);
    }
  );

  test("run executes the hook", async () => {
    await writeCleanupHook(`printf 'ran\\n' >> ${shellQuote(markerPath)}`);
    const runner = new KeptWorktreeCleanupRunner(config, secretsStore);
    const metadata = await getMetadata();
    const result = await runner.run(metadata);
    expect(result.ranProjects).toEqual([projectPath]);
    expect(await fs.readFile(markerPath, "utf8")).toBe("ran\n");
  });
});
