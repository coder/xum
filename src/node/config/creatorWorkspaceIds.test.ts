import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Config } from "@/node/config";
import { getTaskDepthFromConfig } from "@/node/services/taskUtils";

const PROJECT = "/home/user/project";

interface DiskRow {
  id: string;
  [key: string]: unknown;
}

/** Legacy rows from a build without creatorWorkspaceId: a task tree and a delegated target. */
function legacyRows(): DiskRow[] {
  const row = (id: string, fields: Record<string, unknown> = {}): DiskRow => ({
    id,
    name: id,
    path: path.join("/tmp/src/project", id),
    ...fields,
  });
  return [
    row("root000001"),
    row("child00001", {
      parentWorkspaceId: "root000001",
      agentId: "explore",
      taskStatus: "reported",
      taskPrompt: "look around",
      taskTrunkBranch: "main",
    }),
    row("grandchild", { parentWorkspaceId: "child00001", taskStatus: "running" }),
    // A delegated target whose creator died before its handle record persisted (#4983).
    row("target0001", {
      delegatedCreation: { handleId: "wst_handle", ownerWorkspaceId: "root000001" },
    }),
  ];
}

describe("creatorWorkspaceId backfill on load", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-creator-backfill-"));
    configFile = path.join(tempDir, "config.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeRows(rows: DiskRow[]): void {
    fs.writeFileSync(configFile, JSON.stringify({ projects: [[PROJECT, { workspaces: rows }]] }));
  }

  function diskRows(): DiskRow[] {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf-8")) as {
      projects: Array<[string, { workspaces: DiskRow[] }]>;
    };
    return parsed.projects.flatMap(([, project]) => project.workspaces);
  }

  async function creatorsAfterLoad(): Promise<Record<string, string | undefined>> {
    const config = new Config(tempDir);
    const metadata = await config.getAllWorkspaceMetadata();
    // Load-time migrations persist through the edit queue; an identity edit flushes them.
    await config.editConfig((cfg) => cfg);
    return Object.fromEntries(metadata.map((entry) => [entry.id, entry.creatorWorkspaceId]));
  }

  it("names every legacy child's recorded creator, persists it, and a second load changes nothing", async () => {
    writeRows(legacyRows());

    const expected = {
      root000001: undefined,
      child00001: "root000001",
      grandchild: "child00001",
      target0001: "root000001",
    };
    expect(await creatorsAfterLoad()).toEqual(expected);
    const firstRows = diskRows();
    expect(Object.fromEntries(diskRows().map((row) => [row.id, row.creatorWorkspaceId]))).toEqual(
      expected
    );

    expect(await creatorsAfterLoad()).toEqual(expected);
    expect(diskRows()).toEqual(firstRows);
  });

  it("keeps parentWorkspaceId and every task field of a legacy row", async () => {
    writeRows(legacyRows());
    await creatorsAfterLoad();

    const child = diskRows().find((row) => row.id === "child00001");
    expect(child).toMatchObject({
      parentWorkspaceId: "root000001",
      agentId: "explore",
      taskStatus: "reported",
      taskPrompt: "look around",
      taskTrunkBranch: "main",
    });
  });

  it("names no creator that no longer exists, and never the row itself", async () => {
    writeRows([
      { id: "orphan0001", name: "orphan", path: "/tmp/o", parentWorkspaceId: "removed001" },
      { id: "selfloop01", name: "self", path: "/tmp/s", parentWorkspaceId: "selfloop01" },
      {
        id: "target0002",
        name: "target",
        path: "/tmp/t",
        delegatedCreation: { handleId: "wst_gone", ownerWorkspaceId: "removed002" },
      },
    ]);

    expect(await creatorsAfterLoad()).toEqual({
      orphan0001: undefined,
      selfloop01: undefined,
      target0002: undefined,
    });
    // The legacy link stays for older builds.
    expect(diskRows().find((row) => row.id === "orphan0001")?.parentWorkspaceId).toBe("removed001");
  });

  // Removal now moves a creator's workspaces up in the write that drops its row (see "removing a
  // creator" below), so only a creator removed by an older build, or a creator that leaves a row
  // with a parent no creator above it, stays named. Load keeps that link: it cannot know whom the
  // gone creator was created by, and the link reads as top level.
  it("keeps a stored creator that an older build removed", async () => {
    writeRows([
      { id: "root000001", name: "root", path: "/tmp/r" },
      // Written by the creating backend; the parent link names another workspace.
      {
        id: "child00001",
        name: "child",
        path: "/tmp/c",
        parentWorkspaceId: "root000001",
        creatorWorkspaceId: "removed001",
      },
    ]);

    expect((await creatorsAfterLoad()).child00001).toBe("removed001");
  });

  it("replaces a malformed stored creator with the recorded one", async () => {
    writeRows([
      { id: "root000001", name: "root", path: "/tmp/r" },
      {
        id: "child00001",
        name: "child",
        path: "/tmp/c",
        parentWorkspaceId: "root000001",
        creatorWorkspaceId: 42,
      },
      { id: "loose00001", name: "loose", path: "/tmp/l", creatorWorkspaceId: "" },
    ]);

    expect(await creatorsAfterLoad()).toEqual({
      root000001: undefined,
      child00001: "root000001",
      loose00001: undefined,
    });
    expect(
      Object.hasOwn(diskRows().find((row) => row.id === "loose00001") ?? {}, "creatorWorkspaceId")
    ).toBe(false);
  });
});

describe("removing a creator", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-creator-relink-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function configWith(rows: DiskRow[]): Promise<Config> {
    fs.writeFileSync(
      path.join(tempDir, "config.json"),
      JSON.stringify({ projects: [[PROJECT, { workspaces: rows }]] })
    );
    const config = new Config(tempDir);
    await config.editConfig((cfg) => cfg);
    return config;
  }

  function creatorsOf(config: Config): Record<string, string | undefined> {
    const creators: Record<string, string | undefined> = {};
    for (const project of config.loadConfigOrDefault().projects.values()) {
      for (const row of project.workspaces) creators[row.id ?? ""] = row.creatorWorkspaceId;
    }
    return creators;
  }

  const row = (id: string, fields: Record<string, unknown> = {}): DiskRow => ({
    id,
    name: id,
    path: path.join("/tmp/src/project", id),
    ...fields,
  });

  it("moves the workspaces it created to its own creator, which still exists", async () => {
    const config = await configWith([
      row("root000001"),
      row("middle0001", { creatorWorkspaceId: "root000001" }),
      row("created001", { creatorWorkspaceId: "middle0001" }),
      row("sub0000001", { parentWorkspaceId: "created001", creatorWorkspaceId: "created001" }),
    ]);

    const moved = await config.removeWorkspace("middle0001");

    expect(moved).toEqual(["created001"]);
    expect(creatorsOf(config)).toEqual({
      root000001: undefined,
      created001: "root000001",
      sub0000001: "created001",
    });
  });

  it("leaves the workspaces a top-level creator made at top level, and moves none", async () => {
    const config = await configWith([
      row("root000001"),
      row("created001", { creatorWorkspaceId: "root000001" }),
    ]);

    // With no creator left there is nowhere to move them: the link names a workspace that no
    // longer exists, which every reader of the tree reads as top level.
    expect(await config.removeWorkspace("root000001")).toEqual([]);
    expect(getTaskDepthFromConfig(config.loadConfigOrDefault(), "created001")).toBe(0);
  });
});
