import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Workspace } from "@/common/types/project";
import { Config } from "@/node/config";
import { buildMessagingIsolation } from "@/node/config/messagingIsolation";

const PROJECT = "/home/user/project";

function row(id: string, fields: Partial<Workspace> = {}): Workspace {
  return { id, name: id, path: path.join("/tmp/src/project", id), ...fields };
}

const WORKFLOW = { workflowTask: { runId: "wfr_run", stepId: "step" } };
const BEST_OF = { bestOf: { groupId: "group", index: 0, total: 2 } };

describe("messaging isolation across removals", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-messaging-isolation-"));
    configFile = path.join(tempDir, "config.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeRows(rows: unknown[]): void {
    fs.writeFileSync(configFile, JSON.stringify({ projects: [[PROJECT, { workspaces: rows }]] }));
  }

  function isolationOf(config: Config): Record<string, string> {
    return Object.fromEntries(buildMessagingIsolation(config.loadConfigOrDefault(), () => null));
  }

  it("never lowers a moved workspace's isolation, and workflow wins over best-of", async () => {
    writeRows([
      row("root"),
      row("worker", { parentWorkspaceId: "root", ...WORKFLOW }),
      row("candidate", { creatorWorkspaceId: "worker", parentWorkspaceId: "worker", ...BEST_OF }),
      row("made", { creatorWorkspaceId: "candidate" }),
      row("plain", { creatorWorkspaceId: "root" }),
      row("by-plain", { creatorWorkspaceId: "plain" }),
    ]);
    const config = new Config(tempDir);
    const before = isolationOf(config);
    expect(before).toEqual({ worker: "workflow", candidate: "workflow", made: "workflow" });

    // Each removal moves "made" up a level; it keeps what it had, whatever its new creator is.
    expect(await config.removeWorkspace("candidate")).toEqual(["made"]);
    expect(isolationOf(config)).toEqual({ worker: "workflow", made: "workflow" });
    expect(await config.removeWorkspace("worker")).toEqual(["made"]);
    expect(isolationOf(config)).toEqual({ made: "workflow" });

    // A removal of a creator that is not isolated writes nothing.
    expect(await config.removeWorkspace("plain")).toEqual(["by-plain"]);
    const rows = config.loadConfigOrDefault().projects.get(PROJECT)?.workspaces ?? [];
    expect(rows.find((workspace) => workspace.id === "by-plain")).not.toHaveProperty(
      "inheritedMessagingIsolation"
    );
  });

  it("reads a damaged kept isolation as workflow, so the project list still loads", async () => {
    writeRows([
      row("root"),
      { ...row("damaged", { creatorWorkspaceId: "root" }), inheritedMessagingIsolation: "bogus" },
      row("kept", { creatorWorkspaceId: "root", inheritedMessagingIsolation: "best-of" }),
      row("below", { creatorWorkspaceId: "kept" }),
    ]);
    const config = new Config(tempDir);
    expect(isolationOf(config)).toEqual({ damaged: "workflow", kept: "best-of", below: "best-of" });
    const metadata = await config.getAllWorkspaceMetadata();
    expect(metadata.map((entry) => entry.id).sort()).toEqual(["below", "damaged", "kept", "root"]);
  });

  it("keeps the kept isolation through a metadata round trip of the row", async () => {
    writeRows([
      row("root"),
      row("kept", { creatorWorkspaceId: "root", inheritedMessagingIsolation: "workflow" }),
    ]);
    const config = new Config(tempDir);
    const metadata = (await config.getAllWorkspaceMetadata()).find((entry) => entry.id === "kept");
    if (metadata == null) throw new Error("kept is not listed");
    // Metadata does not carry the field: the rewrite of an existing row must keep it from the row.
    await config.addWorkspace(PROJECT, metadata);
    expect(isolationOf(config)).toEqual({ kept: "workflow" });
  });

  // Workflow ownership is the stronger isolation wherever the two meet: the refusal names the
  // workflow journal, which a best-of creator or a later best-of removal must not replace.
  it("keeps a kept workflow isolation through the removal of a best-of creator", async () => {
    writeRows([
      row("root"),
      row("candidate", { parentWorkspaceId: "root", ...BEST_OF }),
      row("made", { creatorWorkspaceId: "candidate", inheritedMessagingIsolation: "workflow" }),
    ]);
    const config = new Config(tempDir);
    expect(isolationOf(config)).toEqual({ candidate: "best-of", made: "workflow" });

    expect(await config.removeWorkspace("candidate")).toEqual(["made"]);
    expect(isolationOf(config)).toEqual({ made: "workflow" });
    const rows = config.loadConfigOrDefault().projects.get(PROJECT)?.workspaces ?? [];
    expect(rows.find((workspace) => workspace.id === "made")?.inheritedMessagingIsolation).toBe(
      "workflow"
    );
  });

  it("reads a workflow task under a best-of candidate, and a candidate that kept workflow, as workflow", () => {
    writeRows([
      row("root"),
      row("candidate", { parentWorkspaceId: "root", ...BEST_OF }),
      row("worker", { parentWorkspaceId: "candidate", ...WORKFLOW }),
      row("kept-candidate", {
        parentWorkspaceId: "root",
        ...BEST_OF,
        inheritedMessagingIsolation: "workflow",
      }),
    ]);
    expect(isolationOf(new Config(tempDir))).toEqual({
      candidate: "best-of",
      worker: "workflow",
      "kept-candidate": "workflow",
    });
  });
});
