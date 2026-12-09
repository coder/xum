import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import {
  MAX_WATCHERS_PER_WORKSPACE,
  WatcherLimitError,
  WatcherStore,
  type ArmedStatusInput,
  type WatcherSpec,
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

function spec(): Omit<WatcherSpec, "scriptFile"> {
  return {
    cwd: root,
    everySecs: 600,
    monitor: { filter: "FAIL", filterExclude: false, cooldownMs: 1000, wakeOnExit: true },
    wake: { context: "reset" },
    expiresAt: null,
    wakeCapPerDay: 24,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

const STATUS: ArmedStatusInput = {
  state: "active",
  nextRunAt: "2026-12-01T00:00:00.000Z",
  failures: 0,
};

test("a workspace ID that is not one session dir name is refused before any file is touched", async () => {
  const store = new WatcherStore({ sessionsDir });
  for (const workspaceId of ["..", ".", "../outside", "a/b"]) {
    const outcome = await store.upsert(workspaceId, "w", spec(), STATUS, "echo hi\n").then(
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
    spec: { ...spec(), scriptFile: "0123456789abcdef.sh" },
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
          spec: { ...spec(), scriptFile: "../../../outside.sh" },
          status: { ...STATUS, generation: 0, wakeTimes: [], wakes: 0 },
        },
        // Durable watchers always run in the workspace's sandbox: no record can opt out of it.
        {
          name: "outside",
          spec: { ...spec(), scriptFile: "fedcba9876543210.sh", sandbox: "outside" },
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
  await store.upsert(WORKSPACE, "good", spec(), STATUS, "echo hi\n");
  expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual([
    "kept",
    "good",
  ]);
});

test("a top-level key another Xum wrote is ignored: every watcher loads and the next write drops the key", async () => {
  const store = new WatcherStore({ sessionsDir });
  const filePath = path.join(sessionsDir, WORKSPACE, "watchers.json");
  const record = (name: string, scriptFile: string) => ({
    name,
    spec: { ...spec(), scriptFile },
    status: { ...STATUS, generation: 0, wakeTimes: [], wakes: 0 },
  });
  await fsPromises.writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      watchers: [record("ci", "0123456789abcdef.sh"), record("deploy", "fedcba9876543210.sh")],
      wakes: [],
      wakeTimes: [1],
    })
  );

  expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual([
    "ci",
    "deploy",
  ]);
  await store.update(WORKSPACE, () => undefined);
  const saved = JSON.parse(await fsPromises.readFile(filePath, "utf8")) as Record<string, unknown>;
  expect(Object.keys(saved).sort()).toEqual(["version", "wakes", "watchers"]);
  const entries = await fsPromises.readdir(path.join(sessionsDir, WORKSPACE));
  expect(entries.filter((entry) => entry.startsWith("watchers.corrupt-"))).toEqual([]);
});

test("a watchers.json that is not a watchers file is kept aside", async () => {
  const store = new WatcherStore({ sessionsDir });
  const filePath = path.join(sessionsDir, WORKSPACE, "watchers.json");
  for (const original of ["{not json", JSON.stringify({ version: 2, watchers: [], wakes: [] })]) {
    await fsPromises.writeFile(filePath, original);

    expect((await store.read(WORKSPACE)).watchers).toEqual([]);
    await store.upsert(WORKSPACE, "good", spec(), STATUS, "echo hi\n");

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

test("a read that found a corrupt file never moves aside the valid file a concurrent arm saved", async () => {
  const store = new WatcherStore({ sessionsDir });
  const filePath = path.join(sessionsDir, WORKSPACE, "watchers.json");
  await fsPromises.writeFile(filePath, "{not json");
  const readFile = fsPromises.readFile;
  let releaseFirstRead!: () => void;
  const firstReadHeld = new Promise<void>((resolve) => (releaseFirstRead = resolve));
  let reads = 0;
  const spy = spyOn(fsPromises, "readFile").mockImplementation((async (
    ...args: Parameters<typeof readFile>
  ) => {
    // Counted at the call: the arm's read may finish first, and holding it would deadlock.
    const first = reads++ === 0;
    const content = await readFile(...args);
    if (first) await firstReadHeld;
    return content;
  }) as typeof readFile);
  try {
    const pendingRead = store.read(WORKSPACE);
    await store.upsert(WORKSPACE, "good", spec(), STATUS, "echo hi\n");
    releaseFirstRead();
    await pendingRead;
  } finally {
    spy.mockRestore();
  }

  expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual(["good"]);
});

test("a re-arm whose save fails keeps the old script with the old spec", async () => {
  const store = new WatcherStore({ sessionsDir });
  await store.upsert(WORKSPACE, "ci", spec(), STATUS, "echo old\n");
  const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const rename = fs.rename;
  const spy = spyOn(fs, "rename").mockImplementation(((
    from: string,
    to: string,
    callback: (error: NodeJS.ErrnoException | null) => void
  ) => {
    if (to.endsWith("watchers.json")) callback(failure);
    else rename(from, to, callback);
  }) as typeof fs.rename);
  let outcome: unknown;
  try {
    outcome = await store
      .upsert(WORKSPACE, "ci", { ...spec(), everySecs: 60 }, STATUS, "echo new\n")
      .catch((error: unknown) => error);
  } finally {
    spy.mockRestore();
  }

  expect(outcome).toBe(failure);
  const [record] = (await store.read(WORKSPACE)).watchers;
  expect(record.spec.everySecs).toBe(600);
  expect(await store.readScript(WORKSPACE, record.spec)).toBe("echo old\n");

  const { record: rearmed } = await store.upsert(WORKSPACE, "ci", spec(), STATUS, "echo new\n");
  expect(await fsPromises.readdir(path.join(sessionsDir, WORKSPACE, "watchers"))).toEqual([
    rearmed.spec.scriptFile,
  ]);
});

test("a full workspace refuses a new watcher name but still re-arms a saved one", async () => {
  const store = new WatcherStore({ sessionsDir });
  for (let i = 0; i < MAX_WATCHERS_PER_WORKSPACE; i++) {
    await store.upsert(WORKSPACE, `w${i}`, spec(), STATUS, "echo hi\n");
  }

  const refused = await store
    .upsert(WORKSPACE, "one-more", spec(), STATUS, "echo hi\n")
    .catch((error: unknown) => error);
  await store.upsert(WORKSPACE, "w0", { ...spec(), everySecs: 60 }, STATUS, "echo new\n");

  expect(refused).toBeInstanceOf(WatcherLimitError);
  const { watchers } = await store.read(WORKSPACE);
  expect(watchers).toHaveLength(MAX_WATCHERS_PER_WORKSPACE);
  expect(watchers.map((watcher) => watcher.name)).not.toContain("one-more");
  expect(await fsPromises.readdir(path.join(sessionsDir, WORKSPACE, "watchers"))).toHaveLength(
    MAX_WATCHERS_PER_WORKSPACE
  );
});

test("a change listener that throws never fails or rolls back a saved arm", async () => {
  const store = new WatcherStore({ sessionsDir });
  store.onChange(() => {
    throw new Error("subscriber bug");
  });

  const { record } = await store.upsert(WORKSPACE, "ci", spec(), STATUS, "echo hi\n");

  expect((await store.read(WORKSPACE)).watchers.map((watcher) => watcher.name)).toEqual(["ci"]);
  expect(await store.readScript(WORKSPACE, record.spec)).toBe("echo hi\n");
});

test("only session dirs that hold watchers are listed, and no sessions dir lists none", async () => {
  const store = new WatcherStore({ sessionsDir });
  await fsPromises.mkdir(path.join(sessionsDir, "ws-empty"));
  await store.upsert(WORKSPACE, "ci", spec(), STATUS, "echo hi\n");
  expect(await store.listWorkspaceIds()).toEqual([WORKSPACE]);

  expect(
    await new WatcherStore({ sessionsDir: path.join(root, "missing") }).listWorkspaceIds()
  ).toEqual([]);
});

test("a sessions dir that cannot be listed fails the listing instead of listing none", async () => {
  const notADir = path.join(root, "file");
  await fsPromises.writeFile(notADir, "");
  const outcome = await new WatcherStore({ sessionsDir: notADir }).listWorkspaceIds().then(
    () => "listed",
    (error: NodeJS.ErrnoException) => error.code
  );
  expect(outcome).toBe("ENOTDIR");
});
