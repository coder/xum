// A bash-only parent's `xum tool task` call holds the child it creates (bridgedHolders.ts). The
// call's side log must name that child as soon as its row exists: the first send's preparation
// takes seconds after that, and a stop or crash in them leaves only the side log to tell the next
// start which call held the child (lostHolders.ts).
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Ok, type Result } from "@/common/types/result";
import type { SendMessageError } from "@/common/types/errors";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  createWorkspaceServiceMocks,
  findWorkspaceInConfig,
  projectWorkspace,
  saveLocalParentWorkspace,
  testTaskSettings,
} from "@/node/services/taskService.testHarness";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { createTaskTool } from "@/node/services/tools/task";
import { createTestToolConfig } from "@/node/services/tools/testHelpers";
import type { StartedWork } from "@/node/services/xumToolBridge/bridgeCallLog";
import { bridgedCallContext } from "@/node/services/xumToolBridge/bridgedCall";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

type SendArgs = Parameters<WorkspaceHost["sendMessage"]>;

interface ExecutableTool {
  execute: (input: unknown, options: unknown) => Promise<unknown>;
}

/** Resolves to `fallback` when `promise` takes longer than the bound. */
async function within<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise,
    new Promise<T>((resolve) => {
      watchdog = setTimeout(() => resolve(fallback), 3_000);
    }),
  ]);
  clearTimeout(watchdog);
  return result;
}

describe("a bridged task call's record of the children it holds", () => {
  test.each([
    ["starts at once", false, "running"],
    ["waits for a slot", true, "queued"],
  ] as const)(
    "names a child that %s before its create returns, once its row exists",
    async (_case, slotTaken, status) => {
      const config = await createTestConfig(rootDir);
      const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
      await config.editConfig((cfg) => {
        cfg.taskSettings = testTaskSettings(1, 3);
        if (slotTaken) {
          cfg.projects.get(projectPath)?.workspaces.push(
            projectWorkspace(projectPath, "busy", "busy", {
              parentWorkspaceId: parentId,
              agentId: "explore",
              taskStatus: "running",
              runtimeConfig: { type: "local" },
            })
          );
        }
        return cfg;
      });
      // The child's first turn is admitted, and its preparation runs until the test lets it end.
      const preparing = Promise.withResolvers<void>();
      const sendMessage = mock(
        async (...args: SendArgs): Promise<Result<void, SendMessageError>> => {
          await args[3]?.onAccepted?.();
          await preparing.promise;
          return Ok(undefined);
        }
      );
      const { workspaceService } = createWorkspaceServiceMocks({ sendMessage });
      const { taskService } = createTaskServiceHarness(config, { workspaceService });
      spyOn(taskService, "waitForAgentReport").mockResolvedValue({ reportMarkdown: "done" });
      let returned = false;
      const create = taskService.create.bind(taskService);
      spyOn(taskService, "create").mockImplementation(async (args) => {
        const created = await create(args);
        returned = true;
        return created;
      });
      const recorded = Promise.withResolvers<{ work: StartedWork; returned: boolean }>();
      const tool = createTaskTool({
        ...createTestToolConfig(rootDir, { workspaceId: parentId }),
        taskService,
      }) as unknown as ExecutableTool;

      const call = tool.execute(
        { agentId: "explore", prompt: "look", title: "Look" },
        {
          toolCallId: "xumtool-1",
          messages: [],
          abortSignal: new AbortController().signal,
          context: bridgedCallContext({
            isHeld: () => false,
            answered: () => undefined,
            bashCall: { messageId: "msg-1", toolCallId: "bash-1" },
            started: (work) => {
              recorded.resolve({ work, returned });
              return Promise.resolve();
            },
          }),
        }
      );
      const first = await within(recorded.promise, null);
      preparing.resolve();
      await call;

      expect(first?.returned).toBe(false);
      const taskIds = first?.work.kind === "tasks" ? first.work.taskIds : [];
      expect(taskIds).toHaveLength(1);
      expect(findWorkspaceInConfig(config, taskIds[0] ?? "")?.taskStatus).toBe(status);
    }
  );
});
