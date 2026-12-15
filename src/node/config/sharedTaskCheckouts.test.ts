import { describe, expect, test } from "bun:test";
import type { ProjectConfig, Workspace } from "@/common/types/project";
import {
  listCheckoutBorrowers,
  unavailableCheckoutLender,
} from "@/node/config/sharedTaskCheckouts";

const CHECKOUT = "/home/user/src/repo/owner";

function row(id: string, fields: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: id,
    path: CHECKOUT,
    createdAt: "2026-12-15T00:00:00.000Z",
    runtimeConfig: { type: "worktree", srcBaseDir: "/home/user/src" },
    ...fields,
  };
}

/** A task(kind: "workspace") target with isolation "none", created by `creatorId`. */
function sharedTarget(id: string, creatorId: string, fields: Partial<Workspace> = {}): Workspace {
  return row(id, { taskIsolation: "none", creatorWorkspaceId: creatorId, ...fields });
}

function projectsOf(...workspaces: Workspace[]): Map<string, ProjectConfig> {
  return new Map([["/home/user/repo", { workspaces }]]);
}

const borrowerIds = (projects: Map<string, ProjectConfig>, id: string) =>
  listCheckoutBorrowers(projects, id).map((workspace) => workspace.id);

describe("listCheckoutBorrowers", () => {
  test("a shared workspace borrows from every workspace on its creator chain", () => {
    // A lends its checkout to B, and B, itself shared, lends it on to C.
    const projects = projectsOf(row("a"), sharedTarget("b", "a"), sharedTarget("c", "b"));

    expect(borrowerIds(projects, "a")).toEqual(["b", "c"]);
    // Removing B would cut C's link to A, so C keeps A's renames only while B is there.
    expect(borrowerIds(projects, "b")).toEqual(["c"]);
    expect(borrowerIds(projects, "c")).toEqual([]);
  });

  test("a workspace at the same path on another host borrows nothing from it", () => {
    const ssh = (host: string) => ({ type: "ssh" as const, host, srcBaseDir: "/home/user/src" });
    const projects = projectsOf(
      row("host-a", { runtimeConfig: ssh("a.example") }),
      row("host-b", { runtimeConfig: ssh("b.example") }),
      sharedTarget("shared-on-a", "host-a", { runtimeConfig: ssh("a.example") })
    );

    expect(borrowerIds(projects, "host-a")).toEqual(["shared-on-a"]);
    expect(borrowerIds(projects, "host-b")).toEqual([]);
  });

  test("an archived shared workspace still borrows from its creator chain", () => {
    const archived = { archivedAt: "2026-12-15T01:00:00.000Z" };
    const projects = projectsOf(
      row("a"),
      sharedTarget("b", "a", archived),
      sharedTarget("c", "b", archived)
    );

    expect(borrowerIds(projects, "a")).toEqual(["b", "c"]);
    expect(borrowerIds(projects, "b")).toEqual(["c"]);
  });

  test("sub-agents and side chats do not count as borrowers", () => {
    const projects = projectsOf(
      row("a"),
      row("sub-agent", { taskIsolation: "none", parentWorkspaceId: "a" }),
      sharedTarget("side-chat", "a", { sideChatParentWorkspaceId: "a" })
    );

    expect(borrowerIds(projects, "a")).toEqual([]);
  });
});

describe("unavailableCheckoutLender", () => {
  test("names the archived owner of a shared target's checkout, through a shared creator", () => {
    const archived = { archivedAt: "2026-12-15T01:00:00.000Z" };
    const projects = projectsOf(
      row("a", archived),
      sharedTarget("b", "a", archived),
      sharedTarget("c", "b", archived)
    );

    expect(unavailableCheckoutLender(projects, "c")).toEqual({
      lender: projects.get("/home/user/repo")?.workspaces[0],
    });
    expect(unavailableCheckoutLender(projects, "a")).toBeUndefined();
  });

  test("reports a shared target whose checkout owner is gone, and nothing while the owner is active", () => {
    expect(unavailableCheckoutLender(projectsOf(sharedTarget("b", "removed")), "b")).toEqual({});
    expect(
      unavailableCheckoutLender(projectsOf(row("a"), sharedTarget("b", "a")), "b")
    ).toBeUndefined();
  });
});
