import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Workspace } from "@/common/types/project";
import { Config } from "@/node/config";

const PROJECT = "/home/user/project";
const STOPPED_AT = "2026-12-16T10:00:00.000Z";

function row(id: string, fields: Record<string, unknown> = {}): Workspace {
  return { id, name: id, path: path.join("/tmp/src/project", id), ...fields };
}

// Workspace.hardStoppedAt through the real config load and save. Rows are the JSON objects
// config.json holds, carried through the normalizers by spread; only Config.addWorkspace's
// metadata round trip rebuilds a row, and keeps the key. A build that knows no such key keeps it
// through a load and save, and drops it in that round trip (measured on c64eee52e64): its creator
// then wakes after a restart, as before the stop was persisted.
describe("a workspace row's hard Stop in config.json", () => {
  let tempDir: string;
  let configFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xum-hard-stop-"));
    configFile = path.join(tempDir, "config.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeRows(rows: unknown[]): void {
    fs.writeFileSync(configFile, JSON.stringify({ projects: [[PROJECT, { workspaces: rows }]] }));
  }

  /** Each row's hard Stop as config.json holds it on disk: absent keys read as missing. */
  function storedStops(): Record<string, unknown> {
    const stored = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
      projects: Array<[string, { workspaces: Array<Record<string, unknown>> }]>;
    };
    return Object.fromEntries(
      stored.projects[0][1].workspaces.map((workspace) => [
        String(workspace.id),
        Object.hasOwn(workspace, "hardStoppedAt") ? workspace.hardStoppedAt : "missing",
      ])
    );
  }

  it("keeps a row's hard Stop through a load, a metadata round trip and a save", async () => {
    writeRows([row("creator", { hardStoppedAt: STOPPED_AT }), row("plain")]);
    const config = new Config(tempDir);
    for (const metadata of await config.getAllWorkspaceMetadata()) {
      await config.addWorkspace(PROJECT, metadata);
    }
    await config.editConfig((cfg) => cfg);

    const loaded = new Config(tempDir).loadConfigOrDefault().projects.get(PROJECT)?.workspaces;
    expect({
      stored: storedStops(),
      loaded: loaded?.map((workspace) => [workspace.id, workspace.hardStoppedAt ?? "missing"]),
    }).toEqual({
      stored: { creator: STOPPED_AT, plain: "missing" },
      loaded: [
        ["creator", STOPPED_AT],
        ["plain", "missing"],
      ],
    });
  });

  // A value that is no time (a hand edit, corruption) reads as no Stop, as a row an older build
  // wrote, so it cannot keep a creator quiet; the save drops it.
  it.each([
    { label: "a word", value: "yesterday" },
    { label: "a number", value: 42 },
    { label: "null", value: null },
    { label: "an empty string", value: "" },
  ])("drops a hard Stop that is $label on load and save", async ({ value }) => {
    writeRows([row("creator", { hardStoppedAt: value })]);
    const config = new Config(tempDir);
    const loaded = config.loadConfigOrDefault().projects.get(PROJECT)?.workspaces[0];
    await config.editConfig((cfg) => cfg);
    expect({
      loaded: loaded != null && Object.hasOwn(loaded, "hardStoppedAt"),
      stored: storedStops(),
    }).toEqual({
      loaded: false,
      stored: { creator: "missing" },
    });
  });
});
