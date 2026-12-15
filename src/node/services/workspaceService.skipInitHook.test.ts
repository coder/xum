import { describe, expect, mock, spyOn, test } from "bun:test";
import path from "path";

import type { WorkspaceInitParams } from "@/node/runtime/Runtime";
import * as runtimeFactory from "@/node/runtime/runtimeFactory";
import { saveWorkspaces } from "./taskService.testHarness";
import { createWorkspaceServiceHarness } from "./workspaceService.testHarness";

// The runtime skips the project's .xum/init hook when its init params say so (LocalRuntime
// tests); a creation asks for that only through create()'s skipInitHook.
describe("WorkspaceService.create and the init hook", () => {
  test.each([
    { label: "skips the hook when asked", options: { skipInitHook: true }, skipped: true },
    { label: "runs the hook by default", options: undefined, skipped: false },
  ])("create() $label", async ({ options, skipped }) => {
    await using harness = await createWorkspaceServiceHarness();
    const projectPath = path.join(harness.rootDir, "proj");
    await saveWorkspaces(harness.config, projectPath, []);
    spyOn(harness.config, "generateStableId").mockReturnValue("ws-init-hook");
    const initStarted = Promise.withResolvers<WorkspaceInitParams>();
    const createRuntimeSpy = spyOn(runtimeFactory, "createRuntime").mockReturnValue({
      createWorkspace: mock(() =>
        Promise.resolve({ success: true as const, workspacePath: path.join(projectPath, "ws") })
      ),
      initWorkspace: mock((params: WorkspaceInitParams) => {
        initStarted.resolve(params);
        return Promise.resolve({ success: true as const });
      }),
    } as unknown as ReturnType<typeof runtimeFactory.createRuntime>);
    try {
      const created = await harness.service.create(
        projectPath,
        "ws",
        undefined,
        "title",
        { type: "local" },
        undefined,
        false,
        undefined,
        options
      );
      expect(created.success).toBe(true);
      expect((await initStarted.promise).skipInitHook === true).toBe(skipped);
    } finally {
      createRuntimeSpy.mockRestore();
    }
  });
});
