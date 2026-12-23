import * as path from "path";
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import * as fsPromises from "fs/promises";
import * as os from "os";
import type { Config } from "@/node/config";
import type { WorkspaceHost } from "@/node/services/taskWorkspaceSeam";
import { findWorkspaceEntry } from "@/node/services/taskUtils";
import { InitStateManager } from "@/node/services/initStateManager";
import { WORKSPACE_TURN_TASK_TAGS } from "@/constants/workspaceTags";
import {
  createWorkspaceTurnManagerHarness,
  finalizeWorkspaceTurnStreamEndForTest,
} from "@/node/services/workspaceTurnManager.testHarness";
import { createWorkspaceServiceForTest } from "@/node/services/workspaceService.testHarness";
import {
  createAIServiceMocks,
  createTestConfig,
  createWorkspaceServiceMocks,
  saveLocalParentWorkspace,
  stubStableIds,
  workspaceTurnStreamEndEvent,
} from "@/node/services/taskService.testHarness";

const TARGET = "aaaaaaaaaa";
const OTHER = "bbbbbbbbbb";

/** A task(kind: workspace, mode: new) target: its creator from birth, and for legacy rows at startup. */
describe("the creator of a delegated target", () => {
  let rootDir: string;
  beforeEach(async () => {
    rootDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "xum-delegated-creator-"));
  });
  afterEach(async () => {
    await fsPromises.rm(rootDir, { recursive: true, force: true });
  });

  /** One backend with a root workspace whose turn created TARGET, and that turn ended. */
  async function createdTarget() {
    const config = await createTestConfig(rootDir);
    stubStableIds(config, ["handle", "turn", TARGET]);
    const { aiService } = createAIServiceMocks(config);
    const real = createWorkspaceServiceForTest({
      config,
      aiService,
      initStateManager: new InitStateManager(config),
    });
    const host = createWorkspaceServiceMocks({
      create: mock((...args: Parameters<WorkspaceHost["create"]>) => real.create(...args)),
      createScratch: mock((...args: Parameters<WorkspaceHost["createScratch"]>) =>
        real.createScratch(...args)
      ),
      clearDelegatedCreationMark: mock((id: string, handleId: string) =>
        real.clearDelegatedCreationMark(id, handleId)
      ),
    });
    const { taskService: manager } = createWorkspaceTurnManagerHarness(config, {
      aiService,
      workspaceService: host.workspaceService,
    });
    const { parentId, projectPath } = await saveLocalParentWorkspace(config, rootDir);
    const created = await manager.createWorkspaceTurn({
      ownerWorkspaceId: parentId,
      prompt: "Summarize",
      title: "Workspace turn",
      workspace: { mode: "new" },
    });
    expect(created.success).toBe(true);
    await finalizeWorkspaceTurnStreamEndForTest(manager, {
      ...workspaceTurnStreamEndEvent(parentId, "msg_handle", "done", {
        taskHandleId: "wst_handle",
        turnId: "turn",
      }),
      workspaceId: TARGET,
    });
    return { config, manager, parentId, projectPath };
  }

  const row = (config: Config, workspaceId = TARGET) =>
    findWorkspaceEntry(config.loadConfigOrDefault(), workspaceId)?.workspace;

  /** What an older build wrote: the same row without the creator link. */
  async function dropCreatorLinks(config: Config) {
    await config.editConfig((cfg) => {
      for (const project of cfg.projects.values()) {
        for (const workspace of project.workspaces) delete workspace.creatorWorkspaceId;
      }
      return cfg;
    });
  }

  test("is stored at creation and outlives the creation mark", async () => {
    const { config, parentId } = await createdTarget();

    expect(row(config)?.delegatedCreation).toBeUndefined();
    expect(row(config)?.creatorWorkspaceId).toBe(parentId);
    const metadata = await config.getAllWorkspaceMetadata();
    expect(metadata.find((entry) => entry.id === TARGET)?.creatorWorkspaceId).toBe(parentId);
    // A delegated target is not a sub-agent.
    expect(row(config)?.parentWorkspaceId).toBeUndefined();
  });

  test("an older build's target gets it from its owner's record at startup, once", async () => {
    const { config, manager, parentId } = await createdTarget();
    await dropCreatorLinks(config);
    expect(row(config)?.creatorWorkspaceId).toBeUndefined();

    await manager.backfillDelegatedTargetCreators();
    expect(row(config)?.creatorWorkspaceId).toBe(parentId);
    const rows = () => JSON.stringify([...config.loadConfigOrDefault().projects]);
    const firstRows = rows();

    await manager.backfillDelegatedTargetCreators();
    expect(rows()).toBe(firstRows);
  });

  test("names no creator whose workspace no longer exists", async () => {
    const { config, manager, parentId } = await createdTarget();
    await dropCreatorLinks(config);
    await config.editConfig((cfg) => {
      for (const project of cfg.projects.values()) {
        project.workspaces = project.workspaces.filter((workspace) => workspace.id !== parentId);
      }
      return cfg;
    });

    await manager.backfillDelegatedTargetCreators();
    expect(row(config)?.creatorWorkspaceId).toBeUndefined();
    // Its tags stay as written.
    expect(row(config)?.tags?.[WORKSPACE_TURN_TASK_TAGS.ownerWorkspaceId]).toBe(parentId);
  });

  test("ignores tags that name a handle which created another workspace", async () => {
    const { config, manager, parentId, projectPath } = await createdTarget();
    await dropCreatorLinks(config);
    // The public create API accepts any tags, so a user-made row can copy TARGET's.
    await config.editConfig((cfg) => {
      cfg.projects.get(projectPath)?.workspaces.push({
        path: path.join(rootDir, "other"),
        id: OTHER,
        name: "other",
        tags: { ...row(config)?.tags },
      });
      return cfg;
    });

    await manager.backfillDelegatedTargetCreators();
    expect(row(config, OTHER)?.creatorWorkspaceId).toBeUndefined();
    expect(row(config)?.creatorWorkspaceId).toBe(parentId);
  });
});
