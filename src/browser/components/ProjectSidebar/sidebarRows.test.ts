import { describe, expect, test } from "bun:test";

import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import { buildSidebarRows, type SidebarRow } from "./sidebarRows";
import type { SidebarTaskGroupModel } from "./sidebarTaskGroups";

function workspace(
  id: string,
  extra: Partial<FrontendWorkspaceMetadata> = {}
): FrontendWorkspaceMetadata {
  return {
    id,
    name: id,
    title: `Title of ${id}`,
    projectName: "app",
    projectPath: "/app",
    namedWorkspacePath: `/app/${id}`,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}
const agent = (
  id: string,
  parentWorkspaceId: string,
  taskStatus: FrontendWorkspaceMetadata["taskStatus"],
  extra: Partial<FrontendWorkspaceMetadata> = {}
) => workspace(id, { parentWorkspaceId, taskStatus, ...extra });

interface Options {
  unfolded?: string[];
  finishedOpen?: string[];
  groupsOpen?: boolean;
  selected?: string;
  retained?: ReadonlyMap<string, SidebarTaskGroupModel[]>;
}

function build(rows: FrontendWorkspaceMetadata[], options: Options = {}) {
  return buildSidebarRows({
    rows,
    isUnfolded: (id) => options.unfolded?.includes(id) === true,
    isFinishedExpanded: (id) => options.finishedOpen?.includes(id) === true,
    isGroupExpanded: () => options.groupsOpen === true,
    retainGroups: () => options.retained ?? new Map(),
    selectedWorkspaceId: options.selected,
  });
}

/** Visible rows as indented lines, the way the sidebar shows them. */
function outline(rows: FrontendWorkspaceMetadata[], options?: Options): string[] {
  const describeRow = (row: SidebarRow) =>
    row.kind === "workspace"
      ? row.id
      : row.kind === "group"
        ? `[${row.group.kind}]`
        : `${row.count} finished`;
  const tree = build(rows, options);
  return tree.roots.flatMap((root) =>
    (tree.rowsByRootId.get(root.id) ?? []).map(
      (row) => `${"  ".repeat(row.meta.depth)}${describeRow(row)}`
    )
  );
}

function findRow(rows: FrontendWorkspaceMetadata[], id: string, options?: Options): SidebarRow {
  const row = [...build(rows, options).rowsByRootId.values()].flat().find((r) => r.id === id);
  if (row == null) throw new Error(`No visible row ${id}`);
  return row;
}

describe("buildSidebarRows", () => {
  const busy = [
    workspace("root"),
    agent("done-1", "root", "reported"),
    agent("builder", "root", "running"),
    agent("tests", "builder", "running"),
    agent("queued", "root", "queued"),
    agent("stopped", "root", "interrupted"),
    workspace("other"),
  ];

  test("a workspace starts folded, also while its agents work", () => {
    expect(outline(busy)).toEqual(["root", "other"]);
    expect(findRow(busy, "root").meta.isUnfolded).toBe(false);
    // Nothing nested: no arrow.
    expect(findRow(busy, "other").meta.isUnfolded).toBeUndefined();
  });

  test("unfolding shows one level, with finished agents behind one line at the end", () => {
    expect(outline(busy, { unfolded: ["root"] })).toEqual([
      "root",
      "  builder",
      "  queued",
      "  2 finished",
      "other",
    ]);
    expect(outline(busy, { unfolded: ["root", "builder"], finishedOpen: ["root"] })).toEqual([
      "root",
      "  builder",
      "    tests",
      "  queued",
      "  2 finished",
      "    done-1",
      "    stopped",
      "other",
    ]);
  });

  test.each<[string, Partial<FrontendWorkspaceMetadata>, "job" | "stream" | null]>([
    ["runs again after a report", { taskStatus: "reported", taskExecutionStatus: "running" }, null],
    ["runs with a stale report time", { taskStatus: "running", reportedAt: "2026-01-01" }, null],
    ["waits for its background job", { taskStatus: "reported" }, "job"],
    ["still streams after an interrupt", { taskStatus: "interrupted" }, "stream"],
  ])("an agent that %s is not finished", (_name, extra, live) => {
    const tree = buildSidebarRows({
      rows: [workspace("root"), agent("child", "root", undefined, extra)],
      isUnfolded: () => true,
      isFinishedExpanded: () => false,
      isGroupExpanded: () => false,
      hasActiveBashMonitor: (id) => id === "child" && live === "job",
      isWorkspaceLiveActive: (id) => id === "child" && live === "stream",
    });
    expect(tree.rowsByRootId.get("root")?.map((row) => row.id)).toEqual(["root", "child"]);
  });

  test("a stale live signal does not bring a reported agent back", () => {
    const tree = buildSidebarRows({
      rows: [workspace("root"), agent("child", "root", "reported")],
      isUnfolded: () => true,
      isFinishedExpanded: () => false,
      isGroupExpanded: () => false,
      isWorkspaceLiveActive: () => true,
    });
    expect(tree.rowsByRootId.get("root")?.map((row) => row.id)).toEqual(["root", "finished:root"]);
  });

  test("a finished agent stays in place while an agent under it works", () => {
    const rows = [
      workspace("root"),
      agent("lead", "root", "reported"),
      agent("helper", "lead", "running"),
    ];
    expect(outline(rows, { unfolded: ["root", "lead"] })).toEqual(["root", "  lead", "    helper"]);
  });

  test("a created workspace never counts as finished, nor does the agent that created it", () => {
    const rows = [
      workspace("root"),
      agent("lead", "root", "reported"),
      workspace("created", { creatorWorkspaceId: "lead" }),
    ];
    expect(outline(rows, { unfolded: ["root", "lead"] })).toEqual([
      "root",
      "  lead",
      "    created",
    ]);
  });

  test("a pinned created workspace is a top-level row, so a fold cannot hide it", () => {
    const rows = [
      workspace("root"),
      workspace("created", {
        creatorWorkspaceId: "root",
        pinnedAt: "2026-01-02T00:00:00.000Z",
      }),
    ];
    expect(outline(rows)).toEqual(["root", "created"]);
  });

  test("reports when unfolding would show only a finished line", () => {
    const rows = [workspace("root"), agent("done", "root", "reported")];
    expect(findRow(rows, "root")).toMatchObject({ hasOnlyFinished: true });
    expect(findRow(busy, "root")).toMatchObject({ hasOnlyFinished: false });
  });

  test("the nearest visible row stands in for an open chat that a fold hides", () => {
    const title = "Title of tests";
    expect(findRow(busy, "root", { selected: "tests" }).meta.foldedSelectionTitle).toBe(title);

    const unfoldedOnce = { selected: "tests", unfolded: ["root"] };
    expect(findRow(busy, "root", unfoldedOnce).meta.foldedSelectionTitle).toBeUndefined();
    expect(findRow(busy, "builder", unfoldedOnce).meta.foldedSelectionTitle).toBe(title);

    const visible = { selected: "tests", unfolded: ["root", "builder"] };
    expect(findRow(busy, "builder", visible).meta.foldedSelectionTitle).toBeUndefined();

    expect(
      findRow(busy, "finished:root", { selected: "done-1", unfolded: ["root"] }).meta
        .foldedSelectionTitle
    ).toBe("Title of done-1");
  });

  test("a repeated config id gives one row", () => {
    const root = workspace("root");
    const child = agent("child", "root", "running");
    expect(outline([root, child, root, child], { unfolded: ["root"] })).toEqual([
      "root",
      "  child",
    ]);
  });

  describe("task groups", () => {
    const candidate = (index: number, taskStatus: FrontendWorkspaceMetadata["taskStatus"]) =>
      agent(`c${index}`, "root", taskStatus, { bestOf: { groupId: "g", index, total: 3 } });
    const step = (id: string, taskStatus: FrontendWorkspaceMetadata["taskStatus"]) =>
      agent(id, "root", taskStatus, { workflowTask: { runId: "wfr_1", stepId: id } });

    test("keep their finished members while other members work", () => {
      const rows = [
        workspace("root"),
        candidate(1, "running"),
        agent("other", "root", "running"),
        candidate(0, "reported"),
        candidate(2, "reported"),
      ];
      expect(
        outline(rows, { unfolded: ["root"], groupsOpen: true, finishedOpen: ["task:root:g"] })
      ).toEqual([
        "root",
        "  [bestOf]",
        "    c1",
        "    2 finished",
        "      c0",
        "      c2",
        "  other",
      ]);
    });

    test("go under the finished line as a whole once they end", () => {
      const rows = [
        workspace("root"),
        step("s1", "reported"),
        step("s2", "reported"),
        agent("solo", "root", "reported"),
      ];
      expect(outline(rows, { unfolded: ["root"], finishedOpen: ["root"] })).toEqual([
        "root",
        "  3 finished",
        "    [workflow]",
        "    solo",
      ]);
    });

    test("a header kept between two workflow steps holds the run's finished steps", () => {
      const rows = [workspace("root"), step("s1", "running")];
      const [header] = [
        ...(build(rows, { unfolded: ["root"] }).rowsByRootId.get("root") ?? []),
      ].filter((row) => row.kind === "group");
      const between = [workspace("root"), step("s1", "reported")];
      const retained = new Map([
        ["root", [{ ...header.group, displayMembers: [], runActiveWithoutMembers: true }]],
      ]);
      expect(outline(between, { unfolded: ["root"], groupsOpen: true, retained })).toEqual([
        "root",
        "  [workflow]",
        "    1 finished",
      ]);
      // The arrow must show even when the run is all there is.
      expect(findRow([workspace("root")], "root", { retained }).meta.isUnfolded).toBe(false);

      // A step with agents of its own is a normal row, working or not, never a row of the header too.
      const withAgents = [
        ...between,
        step("s2", "running"),
        agent("s2-agent", "s2", "running"),
        step("s3", "reported"),
        agent("s3-agent", "s3", "reported"),
      ];
      expect(
        outline(withAgents, {
          unfolded: ["root"],
          groupsOpen: true,
          finishedOpen: ["root", header.id],
          retained,
        })
      ).toEqual([
        "root",
        "  [workflow]",
        "    1 finished",
        "      s1",
        "  s2",
        "  1 finished",
        "    s3",
      ]);
    });

    test("candidates whose creator is gone still share one header", () => {
      const rows = [0, 1].map((index) =>
        workspace(`c${index}`, {
          creatorWorkspaceId: "archived",
          bestOf: { groupId: "g", index, total: 2 },
        })
      );
      expect(outline(rows, { groupsOpen: true })).toEqual(["[bestOf]", "  c0", "  c1"]);
    });
  });

  describe("connectors", () => {
    test("a running agent animates the rail down to its row, folded levels included", () => {
      const rows = [
        workspace("root"),
        agent("queued", "root", "queued"),
        agent("lead", "root", "reported"),
        agent("helper", "lead", "running"),
        agent("last", "root", "queued"),
      ];
      const meta = (id: string) => findRow(rows, id, { unfolded: ["root"] }).meta;
      expect(meta("root").childRail).toEqual({ active: true });
      expect(meta("queued")).toMatchObject({
        connectorPosition: "middle",
        sharedTrunkActiveThroughRow: true,
        sharedTrunkActiveBelowRow: true,
        isBranchActive: false,
      });
      expect(meta("lead")).toMatchObject({
        sharedTrunkActiveThroughRow: true,
        sharedTrunkActiveBelowRow: false,
        isBranchActive: true,
      });
      expect(meta("last")).toMatchObject({
        connectorPosition: "last",
        sharedTrunkActiveThroughRow: false,
      });
    });

    test("a nested row continues the rail of each ancestor that has rows below", () => {
      const nested = findRow(busy, "tests", { unfolded: ["root", "builder"] });
      expect(nested.meta.ancestorTrunks).toEqual([{ depth: 1, active: false }]);
      const lastBranch = findRow(busy, "stopped", { unfolded: ["root"], finishedOpen: ["root"] });
      expect(lastBranch.meta.ancestorTrunks).toEqual([]);
    });
  });
});
