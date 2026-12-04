import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { DockerRuntime } from "@/node/runtime/DockerRuntime";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import * as runtimeHelpers from "@/node/utils/runtime/helpers";
import type { WorkspaceService } from "./workspaceService";
import {
  createWorkspaceServiceHarness,
  withTempMuxRoot,
  type WorkspaceServiceHarness,
} from "./workspaceService.testHarness";

/**
 * A Docker workspace's deletion removes its container with `docker rm -f`, which kills every
 * process in it, so a sub-agent removal must not report the processes it listed before the
 * deletion as still running. When the deletion fails, they are still there.
 */
describe("WorkspaceService sub-agent removal of a Docker workspace", () => {
  let harness: WorkspaceServiceHarness;
  let service: WorkspaceService;
  let projectPath: string;

  beforeEach(async () => {
    harness = await createWorkspaceServiceHarness();
    service = harness.service;
    projectPath = path.join(harness.rootDir, "project");
    await fs.mkdir(projectPath, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: projectPath, stdio: "pipe" });
    await harness.config.editConfig((cfg) => {
      cfg.projects.set(projectPath, {
        workspaces: [
          {
            id: "ffffffff40",
            name: "ws-ffffffff40",
            path: "~/xum/project/ws-ffffffff40",
            runtimeConfig: { type: "docker", image: "img" },
          },
        ],
        trusted: true,
      });
      return cfg;
    });
    spyOn(runtimeFactory, "runBackgroundInit").mockResolvedValue(undefined);
    // The leftover check finds one process in the container.
    spyOn(runtimeHelpers, "execBuffered").mockResolvedValue({
      stdout: "P\t4242\t4242\nDONE\n",
      stderr: "",
      exitCode: 0,
      duration: 0,
    });
  });

  afterEach(async () => {
    mock.restore();
    await harness.cleanup();
  });

  const removeSubagent = (force: boolean) =>
    withTempMuxRoot(() =>
      service.removeWhileTaskTreeLocked("ffffffff40", force, undefined, {
        checkLeftoverProcesses: true,
      })
    );

  test("lists nothing once the container is deleted", async () => {
    spyOn(DockerRuntime.prototype, "deleteWorkspace").mockResolvedValue({
      success: true,
      deletedPath: "/src",
    });

    const result = await removeSubagent(false);

    expect(result.success).toBe(true);
    expect(result.leftoverProcesses).toBeUndefined();
  });

  test("still lists the processes when the container deletion failed", async () => {
    spyOn(DockerRuntime.prototype, "deleteWorkspace").mockResolvedValue({
      success: false,
      error: "docker: daemon unreachable",
    });

    const result = await removeSubagent(true);

    expect(result.leftoverProcesses?.processes).toEqual([{ pid: 4242 }]);
  });
});
