import { describe, expect, it } from "@jest/globals";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { ProjectConfig } from "@/common/types/project";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { buildSidebarRows } from "@/browser/components/ProjectSidebar/sidebarRows";
import {
  buildSortedWorkspacesByProject,
  buildSortedWorkspacesFlat,
  computeDelegatedActivityByWorkspaceId,
  computeSubAgentsSummaryByWorkspaceId,
  computeWorkspaceDepthMap,
  excludeSubAgentRows,
  partitionWorkspacesByAge,
  partitionWorkspacesBySection,
} from "./workspaceFiltering";

// The sidebar nests a workspace under the workspace that created it (creatorWorkspaceId), so a
// task(kind: "workspace") target sits under its owner like a sub-agent under its parent, while it
// keeps being a full workspace (no parentWorkspaceId).

const PROJECT = "/test/project";
const DAY_MS = 24 * 60 * 60 * 1000;

function workspace(
  id: string,
  extra: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return {
    id,
    name: `workspace-${id}`,
    projectName: "test-project",
    projectPath: PROJECT,
    namedWorkspacePath: `${PROJECT}/workspace-${id}`,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    ...extra,
  };
}

/** A task(kind: "workspace") target: it names its creator and has no parent. */
function created(
  id: string,
  creatorId: string,
  extra: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return workspace(id, { creatorWorkspaceId: creatorId, ...extra });
}

/** The backend names a sub-agent's creator only while its parent row exists. */
function subAgent(
  id: string,
  parentId: string,
  extra: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return workspace(id, {
    parentWorkspaceId: parentId,
    creatorWorkspaceId: parentId,
    taskStatus: "running",
    ...extra,
  });
}

function sortedIds(
  rows: FrontendWorkspaceMetadata[],
  recency: Record<string, number> = {}
): string[] {
  const projects = new Map<string, ProjectConfig>([
    [PROJECT, { workspaces: rows.map((row) => ({ path: row.namedWorkspacePath, id: row.id })) }],
  ]);
  const metadata = new Map(rows.map((row) => [row.id, row] as const));
  return (buildSortedWorkspacesByProject(projects, metadata, recency).get(PROJECT) ?? []).map(
    (row) => row.id
  );
}

/** The rows as indented lines with every row unfolded, the way the sidebar nests them. */
function outline(
  rows: FrontendWorkspaceMetadata[],
  recency: Record<string, number> = {}
): string[] {
  const { roots, rowsByRootId } = buildSidebarRows({
    rows: buildSortedWorkspacesFlat(rows, recency),
    isUnfolded: () => true,
    isFinishedExpanded: () => true,
    isGroupExpanded: () => true,
  });
  return roots.flatMap((root) =>
    (rowsByRootId.get(root.id) ?? []).map((row) => "  ".repeat(row.meta.depth) + row.id)
  );
}

describe("workspace CLI runs in the sidebar", () => {
  it("keeps runs under their source across recency changes, including nested launches", () => {
    const rows = [
      workspace("source"),
      workspace("a", { sourceWorkspaceId: "source" }),
      workspace("other"),
      workspace("b", { sourceWorkspaceId: "source" }),
      workspace("nested", { sourceWorkspaceId: "a" }),
    ];
    const recency = { source: 2, a: 4, other: 3, b: 1, nested: 5 };
    const order = ["other", "source", "a", "nested", "b"];
    expect(sortedIds(rows, recency)).toEqual(order);
    const flat = buildSortedWorkspacesFlat(rows, recency);
    expect(outline(rows, recency)).toEqual(["other", "source", "  a", "    nested", "  b"]);
    expect(flat.find((row) => row.id === "a")).toBe(rows[1]);
  });

  it("keeps a run reachable when its source is archived or part of a cycle", () => {
    const rows = [
      workspace("run", { sourceWorkspaceId: "gone" }),
      workspace("child", { sourceWorkspaceId: "run" }),
      workspace("a", { sourceWorkspaceId: "b" }),
      created("b", "a"),
    ];
    expect(computeWorkspaceDepthMap(buildSortedWorkspacesFlat(rows, {}))).toEqual({
      run: 0,
      child: 1,
      a: 0,
      b: 0,
    });
  });

  it("inherits the visible source's section and age tier through a hidden task", () => {
    const section = `${PROJECT}/frontend`;
    // Pinned, so the setting that hides sub-agents keeps the run itself.
    const run = workspace("run", {
      sourceWorkspaceId: "worker",
      pinnedAt: "2026-12-01T00:00:00Z",
    });
    const rows = excludeSubAgentRows([
      workspace("root", { subProjectPath: section }),
      subAgent("worker", "root"),
      run,
    ]);
    // A pinned row leads the list at top level, and still belongs to its source's section and tier.
    expect(outline(rows)).toEqual(["run", "root"]);
    expect(rows[1].creatorWorkspaceId).toBeUndefined();
    expect(run.sourceWorkspaceId).toBe("worker");
    const { bySectionId } = partitionWorkspacesBySection(rows, [{ id: section }]);
    expect(bySectionId.get(section)?.map((row) => row.id)).toEqual(["root", "run"]);
    const now = Date.now();
    const { recent } = partitionWorkspacesByAge(rows, { root: now, run: now - 10 * DAY_MS });
    expect(recent.map((row) => row.id)).toEqual(["root", "run"]);
  });
});

describe("the sidebar tree follows the creator", () => {
  it("lists a created workspace directly under its creator, not by its own recency", () => {
    const rows = [workspace("creator"), workspace("other"), created("target", "creator")];

    // The target is the most recent row; it still follows its creator.
    expect(sortedIds(rows, { creator: 1, other: 2, target: 3 })).toEqual([
      "other",
      "creator",
      "target",
    ]);
  });

  it("renders an idle created workspace nested under its creator", () => {
    const rows = [workspace("creator"), created("target", "creator")];
    expect(outline(rows)).toEqual(["creator", "  target"]);
    expect(computeWorkspaceDepthMap(rows).target).toBe(1);
  });

  it("hides created workspaces and CLI runs with the sub-agents and reports them on the root", () => {
    const rows = [
      workspace("root"),
      subAgent("worker", "root"),
      created("target", "root"),
      workspace("run", { sourceWorkspaceId: "root" }),
      workspace("nested-run", { sourceWorkspaceId: "run" }),
      workspace("orphan-run", { sourceWorkspaceId: "gone" }),
      created("loop-a", "loop-b"),
      created("loop-b", "loop-a"),
    ];
    const options = { isWorkspaceLiveActive: (id: string) => id === "nested-run" };

    expect(excludeSubAgentRows(rows).map((row) => row.id)).toEqual([
      "root",
      "orphan-run",
      "loop-a",
      "loop-b",
    ]);
    expect(computeSubAgentsSummaryByWorkspaceId(rows, options).get("root")).toMatchObject({
      subAgentCount: 4,
      runningSubAgentCount: 2,
    });
    const activeCount = (hideSubAgentRows: boolean) =>
      computeDelegatedActivityByWorkspaceId(rows, { ...options, hideSubAgentRows }).get("root")
        ?.activeCount;
    expect(activeCount(true)).toBe(2);
    // A listed run shows its own status, so its source does not repeat it.
    expect(activeCount(false)).toBe(1);
  });

  it("keeps a pinned workspace listed in its root's section while sub-agents are hidden", () => {
    const section = `${PROJECT}/frontend`;
    const rows = [
      workspace("root", { subProjectPath: section }),
      subAgent("worker", "root"),
      created("target", "worker", { pinnedAt: "2026-12-01T00:00:00Z" }),
      created("made-by-target", "target"),
    ];

    // The opt-in "hide sub-agents" setting lists the rows without the sub-agent.
    const shown = excludeSubAgentRows(rows);
    expect(shown.map((row) => row.id)).toEqual(["root", "target"]);
    expect(outline(shown)).toEqual(["target", "root"]);
    const { unsectioned, bySectionId } = partitionWorkspacesBySection(shown, [{ id: section }]);
    expect(unsectioned).toEqual([]);
    expect(bySectionId.get(section)?.map((row) => row.id)).toEqual(["root", "target"]);
  });

  it("keeps a workspace created by an idle sub-agent in its root's section", () => {
    const section = `${PROJECT}/frontend`;
    const rows = [
      workspace("root", { subProjectPath: section }),
      subAgent("finished", "root", { taskStatus: "reported", reportedAt: "2026-12-01T00:00:00Z" }),
      created("target", "finished"),
    ];

    const { unsectioned, bySectionId } = partitionWorkspacesBySection(rows, [{ id: section }]);
    expect(unsectioned).toEqual([]);
    expect(bySectionId.get(section)?.map((row) => row.id)).toEqual(["root", "finished", "target"]);
  });

  it("keeps a workspace created by an idle sub-agent in its root's age tier", () => {
    const now = Date.now();
    const rows = [
      workspace("root"),
      subAgent("finished", "root", { taskStatus: "reported", reportedAt: "2026-12-01T00:00:00Z" }),
      created("target", "finished"),
      created("pinned", "finished", { pinnedAt: "2026-12-01T00:00:00Z" }),
    ];
    const recency = {
      root: now,
      finished: now,
      target: now - 10 * DAY_MS,
      pinned: now - 40 * DAY_MS,
    };

    const { recent } = partitionWorkspacesByAge(rows, recency);
    expect(recent.map((row) => row.id)).toEqual(["root", "finished", "target", "pinned"]);
    // A pinned row never ages out, even under an old creator.
    const old = { ...recency, root: now - 40 * DAY_MS, finished: now - 40 * DAY_MS };
    expect(partitionWorkspacesByAge(rows, old).recent.map((row) => row.id)).toEqual(["pinned"]);
  });

  it("drops an orphaned sub-agent but keeps a created workspace without a listed creator", () => {
    const rows = [
      workspace("creator"),
      created("nested", "creator"),
      // Creator archived (an archive cascades over its workspaces, which can be unarchived alone)
      // or removed by an older build: a removal now moves them up to the next creator.
      created("orphan", "gone"),
      // Parent row gone: the backend names no creator. Old sub-agents like this must stay hidden.
      workspace("stale-sub-agent", { parentWorkspaceId: "gone", taskStatus: "running" }),
      // Its creator is that dropped sub-agent.
      created("made-by-stale", "stale-sub-agent"),
    ];

    const ids = sortedIds(rows, { creator: 5, nested: 1, orphan: 4, "made-by-stale": 3 });
    expect(ids).toEqual(["creator", "nested", "orphan", "made-by-stale"]);
    const recency = { creator: 5, orphan: 4, "made-by-stale": 3 };
    expect(outline(rows, recency)).toEqual(["creator", "  nested", "orphan", "made-by-stale"]);
  });

  it("renders every member of a creator cycle at top level", () => {
    const rows = [
      workspace("creator"),
      created("loop-a", "loop-b"),
      created("loop-b", "loop-a"),
      created("under-loop", "loop-a"),
      created("nested", "creator"),
    ];

    const ids = sortedIds(rows, { creator: 4, "loop-a": 3, "loop-b": 2, "under-loop": 1 });
    expect(ids).toEqual(["creator", "nested", "loop-a", "under-loop", "loop-b"]);
    expect(outline(rows, { creator: 4, "loop-a": 3, "loop-b": 2 })).toEqual([
      "creator",
      "  nested",
      "loop-a",
      "  under-loop",
      "loop-b",
    ]);
    const { unsectioned, bySectionId } = partitionWorkspacesBySection(rows, [{ id: "/s" }]);
    expect(unsectioned.length + (bySectionId.get("/s")?.length ?? 0)).toBe(rows.length);
  });

  it("keeps a creator cycle at top level when the sidebar hides one of its members", () => {
    // loop-c is a sub-agent on the cycle, so it has no creator and the sidebar hides it. Without
    // it, the stored links loop-a -> loop-b -> loop-c read as a chain once the shown rows are
    // placed again (the depth map, a filter that hides sub-agents): loop-a would nest under loop-b.
    const rows = [
      workspace("root"),
      created("loop-a", "loop-b"),
      created("loop-b", "loop-c"),
      workspace("loop-c", { creatorWorkspaceId: "loop-a", parentWorkspaceId: "root" }),
    ];

    const flattened = buildSortedWorkspacesFlat(rows, { root: 3, "loop-a": 2, "loop-b": 1 });
    expect(flattened.map((row) => row.id)).toEqual(["root", "loop-a", "loop-b"]);
    expect(computeWorkspaceDepthMap(flattened)).toEqual({ root: 0, "loop-a": 0, "loop-b": 0 });
    expect(computeWorkspaceDepthMap(excludeSubAgentRows(flattened))).toEqual({
      root: 0,
      "loop-a": 0,
      "loop-b": 0,
    });
  });

  it("puts a created workspace in its creator's section and age tier", () => {
    const section = `${PROJECT}/frontend`;
    const rows = [workspace("creator", { subProjectPath: section }), created("target", "creator")];

    const { unsectioned, bySectionId } = partitionWorkspacesBySection(rows, [{ id: section }]);
    expect(unsectioned).toEqual([]);
    expect(bySectionId.get(section)?.map((row) => row.id)).toEqual(["creator", "target"]);

    const now = Date.now();
    const { recent } = partitionWorkspacesByAge(rows, {
      creator: now,
      target: now - 10 * DAY_MS,
    });
    expect(recent.map((row) => row.id)).toEqual(["creator", "target"]);
  });
});
