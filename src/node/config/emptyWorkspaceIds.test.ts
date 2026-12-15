import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Config } from "@/node/config";

const PROJECT = "/home/user/project";

interface DiskRow {
  id?: string;
  [key: string]: unknown;
}

// config.json is hand-editable. An empty string in `id` or `parentWorkspaceId` names no
// workspace, so load reads it as absent: the row with an empty id is a legacy row without one,
// which the read-time id migration gives its generated id, and an empty parent is no parent.
describe("empty workspace ids on load", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-empty-ids-"));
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

  async function load(): Promise<{ config: Config; ids: string[] }> {
    const config = new Config(tempDir);
    const metadata = await config.getAllWorkspaceMetadata();
    // Load-time migrations persist through the edit queue; an identity edit flushes them.
    await config.editConfig((cfg) => cfg);
    return { config, ids: metadata.map((entry) => entry.id) };
  }

  it("gives a row with an empty id its generated legacy id and persists it", async () => {
    const blankPath = "/tmp/src/project/blank";
    writeRows([
      { id: "root000001", name: "root", path: "/tmp/src/project/root" },
      { id: "", name: "blank", path: blankPath },
    ]);

    const { config, ids } = await load();

    const legacyId = config.generateLegacyId(PROJECT, blankPath);
    expect(ids.sort()).toEqual([legacyId, "root000001"].sort());
    expect(config.findWorkspace(legacyId)?.workspacePath).toBe(blankPath);
    expect(diskRows().map((row) => row.id)).toEqual(["root000001", legacyId]);
  });

  it("reads an empty parent as none, so the row lists as a plain workspace under its creator", async () => {
    writeRows([
      { id: "root000001", name: "root", path: "/tmp/src/project/root" },
      // A delegated target (#4983) whose parent field was blanked by a hand edit.
      {
        id: "target0001",
        name: "target",
        path: "/tmp/src/project/target",
        parentWorkspaceId: "",
        delegatedCreation: { handleId: "wst_handle", ownerWorkspaceId: "root000001" },
      },
    ]);

    const config = new Config(tempDir);
    const target = (await config.getAllWorkspaceMetadata()).find(
      (entry) => entry.id === "target0001"
    );
    await config.editConfig((cfg) => cfg);

    expect(target?.parentWorkspaceId).toBeUndefined();
    expect(target?.creatorWorkspaceId).toBe("root000001");
    const disk = diskRows().find((row) => row.id === "target0001");
    expect(disk != null && Object.hasOwn(disk, "parentWorkspaceId")).toBe(false);
  });
});
