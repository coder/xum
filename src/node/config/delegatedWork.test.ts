import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Workspace } from "@/common/types/project";
import { Config } from "@/node/config";
import { isDelegatedWorkspace } from "@/node/config/delegatedWork";

const PROJECT = "/home/user/project";

function row(id: string, fields: Partial<Workspace> = {}): Workspace {
  return { id, name: id, path: path.join("/tmp/src/project", id), ...fields };
}

describe("delegated work across removals", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-delegated-work-"));
    configFile = path.join(tempDir, "config.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeRows(rows: unknown[]): void {
    fs.writeFileSync(configFile, JSON.stringify({ projects: [[PROJECT, { workspaces: rows }]] }));
  }

  function delegatedOf(config: Config): string[] {
    const cfg = config.loadConfigOrDefault();
    const ids = (cfg.projects.get(PROJECT)?.workspaces ?? []).map((workspace) => workspace.id);
    return ids.filter((id): id is string => id != null && isDelegatedWorkspace(cfg, id));
  }

  // Rows an older build wrote carry no birth stamp: the removal writes it on the rows it moves.
  it("keeps a moved workspace's delegated work through its creators' removals", async () => {
    writeRows([
      row("root"),
      row("worker", { parentWorkspaceId: "root", creatorWorkspaceId: "root" }),
      row("made", { creatorWorkspaceId: "worker" }),
      row("below", { creatorWorkspaceId: "made" }),
      row("plain", { creatorWorkspaceId: "root" }),
      row("by-plain", { creatorWorkspaceId: "plain" }),
    ]);
    const config = new Config(tempDir);
    expect(delegatedOf(config)).toEqual(["worker", "made", "below"]);

    expect(await config.removeWorkspace("worker")).toEqual(["made"]);
    expect(delegatedOf(config)).toEqual(["made", "below"]);
    expect(await config.removeWorkspace("made")).toEqual(["below"]);
    expect(delegatedOf(config)).toEqual(["below"]);

    // A removal of a creator that runs no delegated work writes nothing.
    expect(await config.removeWorkspace("plain")).toEqual(["by-plain"]);
    const rows = config.loadConfigOrDefault().projects.get(PROJECT)?.workspaces ?? [];
    expect(rows.find((workspace) => workspace.id === "by-plain")).not.toHaveProperty(
      "createdByDelegatedWork"
    );
  });

  it("reads a damaged stamp as set, so the project list still loads", async () => {
    writeRows([
      row("root"),
      { ...row("damaged", { creatorWorkspaceId: "root" }), createdByDelegatedWork: "no" },
      { ...row("off", { creatorWorkspaceId: "root" }), createdByDelegatedWork: false },
    ]);
    const config = new Config(tempDir);
    expect(delegatedOf(config)).toEqual(["damaged", "off"]);
    const metadata = await config.getAllWorkspaceMetadata();
    expect(metadata.map((entry) => entry.id).sort()).toEqual(["damaged", "off", "root"]);
  });

  it("keeps the stamp through a metadata round trip of the row", async () => {
    writeRows([
      row("root"),
      row("made", { creatorWorkspaceId: "root", createdByDelegatedWork: true }),
    ]);
    const config = new Config(tempDir);
    const metadata = (await config.getAllWorkspaceMetadata()).find((entry) => entry.id === "made");
    if (metadata == null) throw new Error("made is not listed");
    // Metadata does not carry the field: the rewrite of an existing row must keep it from the row.
    await config.addWorkspace(PROJECT, metadata);
    expect(delegatedOf(config)).toEqual(["made"]);
  });
});
