import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import {
  WatcherStore,
  watcherScriptFileName,
  type WatcherSpec,
  type WatcherStatus,
} from "./watcherStore";

const WORKSPACE = "ws-1";

let root: string;
let sessionsDir: string;

beforeEach(async () => {
  root = await fsPromises.mkdtemp(path.join(os.tmpdir(), "watcher-store-"));
  sessionsDir = path.join(root, "sessions");
  await fsPromises.mkdir(path.join(sessionsDir, WORKSPACE), { recursive: true });
});

afterEach(async () => {
  await fsPromises.rm(root, { recursive: true, force: true });
});

function spec(name: string): WatcherSpec {
  return {
    scriptFile: watcherScriptFileName(name),
    cwd: root,
    sandbox: "inside",
    everySecs: 600,
    monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    wake: { context: "reset" },
    expiresAt: null,
    wakeCapPerDay: 24,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

const STATUS: Omit<WatcherStatus, "generation" | "run" | "matches" | "wakeTimes" | "wakes"> = {
  state: "active",
  nextRunAt: "2026-12-01T00:00:00.000Z",
  failures: 0,
};

test("a workspace ID that is not one session dir name is refused before any file is touched", async () => {
  const store = new WatcherStore({ sessionsDir });
  for (const workspaceId of ["..", ".", "../outside", "a/b"]) {
    const outcome = await store.upsert(workspaceId, "w", spec("w"), STATUS, "echo hi\n").then(
      () => "saved",
      () => "refused"
    );
    expect(outcome).toBe("refused");
  }
  expect(await fsPromises.readdir(root)).toEqual(["sessions"]);
  expect(await fsPromises.readdir(sessionsDir)).toEqual([WORKSPACE]);
});

test("an invalid watcher record is dropped alone, and its script path is never followed", async () => {
  const store = new WatcherStore({ sessionsDir });
  const filePath = path.join(sessionsDir, WORKSPACE, "watchers.json");
  const kept = {
    name: "kept",
    spec: spec("kept"),
    status: { ...STATUS, generation: 0, wakeTimes: [], wakes: 0 },
  };
  await fsPromises.writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      watchers: [
        // Valid in every other way, but its script points outside the watchers dir.
        {
          name: "evil",
          spec: { ...spec("evil"), scriptFile: "../../../outside.sh" },
          status: { ...STATUS, generation: 0, wakeTimes: [], wakes: 0 },
        },
        kept,
      ],
      wakes: [{ id: "broken" }],
    })
  );

  const file = await store.read(WORKSPACE);
  expect(file.watchers.map((watcher) => watcher.name)).toEqual(["kept"]);
  expect(file.wakes).toEqual([]);
  await store.upsert(WORKSPACE, "good", spec("good"), STATUS, "echo hi\n");
  expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual([
    "kept",
    "good",
  ]);
});

test("a watchers.json that is not a watchers file is kept aside", async () => {
  const store = new WatcherStore({ sessionsDir });
  const filePath = path.join(sessionsDir, WORKSPACE, "watchers.json");
  for (const original of ["{not json", JSON.stringify({ version: 2, watchers: [], wakes: [] })]) {
    await fsPromises.writeFile(filePath, original);

    expect((await store.read(WORKSPACE)).watchers).toEqual([]);
    await store.upsert(WORKSPACE, "good", spec("good"), STATUS, "echo hi\n");

    const entries = await fsPromises.readdir(path.join(sessionsDir, WORKSPACE));
    const backups = await Promise.all(
      entries
        .filter((entry) => entry.startsWith("watchers.corrupt-"))
        .map((entry) => fsPromises.readFile(path.join(sessionsDir, WORKSPACE, entry), "utf8"))
    );
    expect(backups).toContain(original);
    expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual(["good"]);
    for (const entry of entries.filter((entry) => entry.startsWith("watchers.corrupt-"))) {
      await fsPromises.rm(path.join(sessionsDir, WORKSPACE, entry));
    }
  }
});
