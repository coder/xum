import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createMuxMessage, type MuxMessage } from "@/common/types/message";
import type { Config } from "@/node/config";
import {
  findTurnUserRow,
  recordLaunchToolPolicy,
  sendLaunchesTurn,
  type LaunchToolPolicy,
} from "./launchToolPolicy";
import { createTestHistoryService } from "./testHistoryService";

/** A user row as AgentSession writes it: a launch's row carries its own id as launchId. */
function userRow(id: string, launchesTurn: boolean): MuxMessage {
  return createMuxMessage(id, "user", id, launchesTurn ? { launchId: id } : {});
}

/** A copy under a new id with the same metadata, as token budget recovery makes one. */
function copyOf(row: MuxMessage, id: string): MuxMessage {
  return { ...row, id, metadata: { ...row.metadata } };
}

const STORED: LaunchToolPolicy = {
  agentId: "editor",
  toolPolicy: [{ regex_match: "bash", action: "disable" }],
  turnUserRowId: "launch",
};

describe("sendLaunchesTurn", () => {
  it("launches a workspace that has no stored launch, whatever its row", () => {
    expect(sendLaunchesTurn(undefined, undefined)).toBe(true);
    expect(sendLaunchesTurn(userRow("automatic", false), undefined)).toBe(true);
  });

  it("launches a new row written as a launch", () => {
    expect(sendLaunchesTurn(userRow("next", true), STORED)).toBe(true);
  });

  it("treats a copy of a launch row under a new id as the same launch", () => {
    expect(sendLaunchesTurn(copyOf(userRow("launch", true), "recovery"), STORED)).toBe(false);
    expect(sendLaunchesTurn(copyOf(userRow("next", true), "recovery"), STORED)).toBe(false);
  });

  it("treats a retry of the stored launch's row, and any row not written as a launch, as bounded", () => {
    expect(sendLaunchesTurn(userRow("launch", true), STORED)).toBe(false);
    expect(sendLaunchesTurn(userRow("continuation", false), STORED)).toBe(false);
    expect(sendLaunchesTurn(undefined, STORED)).toBe(false);
  });
});

describe("findTurnUserRow", () => {
  it("returns the named row, else the last user row", () => {
    const rows = [
      userRow("a", true),
      createMuxMessage("r", "assistant", "ok"),
      userRow("b", false),
    ];
    expect(findTurnUserRow(rows, "a")?.id).toBe("a");
    expect(findTurnUserRow(rows, "missing")?.id).toBe("b");
    expect(findTurnUserRow(rows, undefined)?.id).toBe("b");
  });
});

describe("recordLaunchToolPolicy", () => {
  let config: Config;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ config, cleanup } = await createTestHistoryService());
    await config.editConfig((current) => {
      current.projects.set("/project", { workspaces: [{ id: "ws", name: "ws", path: "/ws" }] });
      return current;
    });
  });
  afterEach(() => cleanup());

  const storedOf = () => config.loadConfigOrDefault().projects.get("/project")?.workspaces[0];

  it("stores the launch on the workspace entry, where the next resolution reads it", async () => {
    await recordLaunchToolPolicy(config, "ws", STORED, undefined);
    expect(storedOf()?.launchToolPolicy).toEqual(STORED);

    const next = { ...STORED, toolPolicy: [], turnUserRowId: "next" };
    await recordLaunchToolPolicy(config, "ws", next, STORED);
    expect(storedOf()?.launchToolPolicy).toEqual(next);
  });

  it("leaves the config alone for a workspace it does not hold, and never throws", async () => {
    await recordLaunchToolPolicy(config, "gone", STORED, undefined);
    expect(storedOf()?.launchToolPolicy).toBeUndefined();
    const failing = {
      editConfigIfChanged: () => Promise.reject(new Error("disk full")),
    } as unknown as Config;
    expect(await recordLaunchToolPolicy(failing, "ws", STORED, undefined)).toBeUndefined();
  });
});
