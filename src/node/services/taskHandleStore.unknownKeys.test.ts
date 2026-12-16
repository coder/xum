/**
 * A handle record a newer build wrote, with keys this build does not know: it still reads, a
 * read-modify-write saves those keys back, and no tool result shows them to the model.
 *
 * Run: bun test ./src/node/services/taskHandleStore.unknownKeys.test.ts
 */
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Config } from "@/node/config";
import { TaskHandleStore } from "@/node/services/taskHandleStore";
import {
  createTaskServiceHarness,
  createTaskServiceTestRoot,
  removeTaskServiceTestRoot,
} from "@/node/services/taskService.shared.testHarness";
import {
  createTestConfig,
  projectWorkspace,
  saveWorkspaces,
  testTaskSettings,
  workspaceTurnManagerFor,
  workspaceTurnRecord,
} from "@/node/services/taskService.testHarness";
import { createTaskAwaitTool } from "@/node/services/tools/task_await";
import { createTaskListTool } from "@/node/services/tools/task_list";
import { createTestToolConfig, mockToolCallOptions } from "@/node/services/tools/testHelpers";

const OWNER = "owner";
const HANDLE = "wst_newer";

let rootDir: string;
beforeEach(async () => {
  rootDir = await createTaskServiceTestRoot();
});
afterEach(async () => {
  await removeTaskServiceTestRoot(rootDir);
});

const handleFile = (config: Config) =>
  path.join(config.sessionsDir, OWNER, "task-handles", `${HANDLE}.json`);

/** A completed turn's record as a newer build writes it: a new top-level and nested key. */
async function writeNewerRecord(config: Config): Promise<void> {
  await new TaskHandleStore(config).upsertWorkspaceTurn(
    workspaceTurnRecord(OWNER, "target", HANDLE, "completed", {
      createdWorkspace: true,
      reportMarkdown: "Done",
      finalMessageRef: { messageId: "msg-done", agentId: "exec", usageSummary: { totalTokens: 3 } },
    })
  );
  const record = JSON.parse(await fsPromises.readFile(handleFile(config), "utf-8")) as {
    finalMessageRef: Record<string, unknown> & { usageSummary: Record<string, unknown> };
  };
  record.finalMessageRef.newerRefKey = "ref";
  record.finalMessageRef.usageSummary.newerUsageKey = 1;
  await fsPromises.writeFile(
    handleFile(config),
    JSON.stringify({ ...record, newerTopKey: { any: "value" } })
  );
}

const UNKNOWN_KEYS = ["newerTopKey", "newerRefKey", "newerUsageKey"];

async function setUp() {
  const config = await createTestConfig(rootDir);
  const projectPath = path.join(rootDir, "repo");
  await saveWorkspaces(
    config,
    projectPath,
    [
      projectWorkspace(projectPath, OWNER, OWNER, { runtimeConfig: { type: "local" } }),
      projectWorkspace(projectPath, "target", "target", {
        runtimeConfig: { type: "local" },
        creatorWorkspaceId: OWNER,
      }),
    ],
    testTaskSettings()
  );
  await writeNewerRecord(config);
  return config;
}

describe("a handle record with keys a newer build added", () => {
  test("it reads, and its owner's scan stays complete", async () => {
    const config = await setUp();
    const store = new TaskHandleStore(config);
    const scan = await store.scanWorkspaceTurns(OWNER);
    expect({
      status: (await store.getWorkspaceTurn(OWNER, HANDLE))?.status ?? "missing",
      listed: scan.records.map((record) => record.handleId),
      complete: scan.complete,
    }).toEqual({ status: "completed", listed: [HANDLE], complete: true });
  });

  // Calibration: a reader that strips unknown keys reads the record but saves it without them.
  test("a read-modify-write saves the unknown keys back", async () => {
    const config = await setUp();
    const updated = await new TaskHandleStore(config).updateWorkspaceTurn(
      OWNER,
      HANDLE,
      (record) => ({ ...record, terminalAttentionNotifiedAt: "2026-06-19T00:00:00.000Z" })
    );
    const onDisk = JSON.parse(await fsPromises.readFile(handleFile(config), "utf-8")) as {
      newerTopKey?: unknown;
      terminalAttentionNotifiedAt?: string;
      finalMessageRef: { newerRefKey?: unknown; usageSummary: { newerUsageKey?: unknown } };
    };
    expect({
      updated: updated != null,
      marker: onDisk.terminalAttentionNotifiedAt,
      top: onDisk.newerTopKey,
      ref: onDisk.finalMessageRef.newerRefKey,
      usage: onDisk.finalMessageRef.usageSummary.newerUsageKey,
    }).toEqual({
      updated: true,
      marker: "2026-06-19T00:00:00.000Z",
      top: { any: "value" },
      ref: "ref",
      usage: 1,
    });
  });

  test("task_await and task_list show the model none of the unknown keys", async () => {
    const config = await setUp();
    const { taskService } = createTaskServiceHarness(config);
    const toolConfig = {
      ...createTestToolConfig(rootDir, {
        workspaceId: OWNER,
        sessionsDir: path.join(config.sessionsDir, OWNER),
      }),
      taskService,
      workspaceTurnManager: workspaceTurnManagerFor(taskService),
    };
    const awaited: unknown = await createTaskAwaitTool(toolConfig).execute!(
      { task_ids: [HANDLE], timeout_secs: 0 },
      mockToolCallOptions
    );
    const listed: unknown = await createTaskListTool(toolConfig).execute!(
      { statuses: ["completed"] },
      mockToolCallOptions
    );
    const awaitedText = JSON.stringify(awaited);
    const listedText = JSON.stringify(listed);
    expect({
      awaitedShowsTurn: awaitedText.includes("msg-done"),
      listedShowsTurn: listedText.includes(HANDLE),
      leaked: UNKNOWN_KEYS.filter((key) => awaitedText.includes(key) || listedText.includes(key)),
    }).toEqual({ awaitedShowsTurn: true, listedShowsTurn: true, leaked: [] });
  });
});
