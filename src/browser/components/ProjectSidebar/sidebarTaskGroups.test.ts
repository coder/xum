import { describe, expect, test } from "bun:test";

import { DEFAULT_RUNTIME_CONFIG } from "@/common/constants/workspace";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import {
  collectActiveWorkflowGroupKeys,
  computeSidebarTaskGroups,
  shortenWorkflowRunId,
} from "./sidebarTaskGroups";

function createWorkspace(
  id: string,
  opts?: {
    parentWorkspaceId?: string;
    taskStatus?: FrontendWorkspaceMetadata["taskStatus"];
    taskExecutionStatus?: FrontendWorkspaceMetadata["taskExecutionStatus"];
    title?: string;
    createdAt?: string;
    bestOf?: FrontendWorkspaceMetadata["bestOf"];
    workflowTask?: FrontendWorkspaceMetadata["workflowTask"];
  }
): FrontendWorkspaceMetadata {
  return {
    id,
    name: `${id}-name`,
    title: opts?.title ?? id,
    projectName: "demo",
    projectPath: "/projects/demo",
    namedWorkspacePath: `/projects/demo/${id}`,
    runtimeConfig: DEFAULT_RUNTIME_CONFIG,
    createdAt: opts?.createdAt,
    parentWorkspaceId: opts?.parentWorkspaceId,
    taskExecutionStatus: opts?.taskExecutionStatus,
    taskStatus: opts?.taskStatus,
    bestOf: opts?.bestOf,
    workflowTask: opts?.workflowTask,
  };
}

const parent = createWorkspace("parent");

function workflowChild(
  id: string,
  runId: string,
  opts?: {
    taskStatus?: FrontendWorkspaceMetadata["taskStatus"];
    taskExecutionStatus?: FrontendWorkspaceMetadata["taskExecutionStatus"];
    createdAt?: string;
    workflowName?: string;
    title?: string;
  }
): FrontendWorkspaceMetadata {
  return createWorkspace(id, {
    parentWorkspaceId: "parent",
    taskStatus: opts?.taskStatus ?? "running",
    taskExecutionStatus: opts?.taskExecutionStatus,
    createdAt: opts?.createdAt,
    title: opts?.title,
    workflowTask: {
      runId,
      stepId: `${id}-step`,
      workflowName: opts?.workflowName,
    },
  });
}

describe("computeSidebarTaskGroups", () => {
  test("keeps a reported workflow worker active until its Bash monitor retires", () => {
    const child = workflowChild("watcher", "wfr_monitor", {
      taskStatus: "reported",
      taskExecutionStatus: "completed",
    });
    const rows = [parent, child];
    let monitorActive = true;
    const options = { hasActiveBashMonitor: (id: string) => id === child.id && monitorActive };
    const key = "workflow:parent:wfr_monitor";
    const active = computeSidebarTaskGroups({
      rows,
      allRows: rows,
      ...options,
    }).groupsByStorageKey.get(key);
    expect(active?.runningCount).toBe(1);
    expect(active?.completedCount).toBe(0);
    expect(active?.displayMembers.map((member) => member.id)).toEqual([child.id]);
    expect(collectActiveWorkflowGroupKeys(rows, options).has(key)).toBe(true);

    monitorActive = false;
    const retired = computeSidebarTaskGroups({
      rows,
      allRows: rows,
      ...options,
    }).groupsByStorageKey.get(key);
    expect(retired?.runningCount).toBe(0);
    expect(collectActiveWorkflowGroupKeys(rows, options).has(key)).toBe(false);
  });

  test("groups workflow tasks per runId from the first member, separating concurrent runs", () => {
    const a1 = workflowChild("a1", "wfr_alpha", { workflowName: "review-pipeline" });
    const b1 = workflowChild("b1", "wfr_beta");
    const a2 = workflowChild("a2", "wfr_alpha");
    const single = workflowChild("solo", "wfr_solo");
    const rows = [parent, a1, b1, a2, single];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });

    const alpha = result.groupsByStorageKey.get("workflow:parent:wfr_alpha");
    const beta = result.groupsByStorageKey.get("workflow:parent:wfr_beta");
    const solo = result.groupsByStorageKey.get("workflow:parent:wfr_solo");
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    // Single-member workflow groups form immediately (no min-2 rule).
    expect(solo).toBeDefined();
    // Non-contiguous members (b1 interleaves) still gather under one header.
    expect(alpha?.displayMembers.map((m) => m.id)).toEqual(["a1", "a2"]);
    expect(alpha?.anchorId).toBe("a1");
    expect(alpha?.title).toBe("review-pipeline");
    // Run without a stamped name falls back to the shortened run id.
    expect(beta?.title).toBe(shortenWorkflowRunId("wfr_beta"));
    expect(result.memberGroupStorageKeyByWorkspaceId.get("a2")).toBe("workflow:parent:wfr_alpha");
    expect(result.memberGroupStorageKeyByWorkspaceId.get("b1")).toBe("workflow:parent:wfr_beta");
  });

  test("bestOf grouping wins over workflow metadata and gathers members apart from each other", () => {
    const both = createWorkspace("both", {
      parentWorkspaceId: "parent",
      taskStatus: "running",
      bestOf: { groupId: "bg", index: 0, total: 2 },
      workflowTask: { runId: "wfr_alpha", stepId: "s" },
    });
    const sibling = createWorkspace("sibling", {
      parentWorkspaceId: "parent",
      taskStatus: "running",
      bestOf: { groupId: "bg", index: 1, total: 2 },
    });
    const interloper = createWorkspace("interloper", { parentWorkspaceId: "parent" });
    const rows = [parent, both, interloper, sibling];

    const grouped = computeSidebarTaskGroups({ rows, allRows: rows });
    expect([...grouped.groupsByStorageKey.keys()]).toEqual(["task:parent:bg"]);
    expect(grouped.groupsByStorageKey.get("task:parent:bg")).toMatchObject({
      anchorId: "both",
      displayMembers: [both, sibling],
    });
  });

  test("groups created best-of candidates under their creator", () => {
    // task(kind: "workspace", n: 3) candidates are root rows: a creator and no parent.
    const candidates = [0, 1, 2].map((index) => ({
      ...createWorkspace(`candidate-${index}`, {
        title: `Candidate ${index}`,
        bestOf: { groupId: "created", index, total: 3 },
      }),
      creatorWorkspaceId: "parent",
    }));
    const rows = [parent, ...candidates.slice().reverse()];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });

    const group = result.groupsByStorageKey.get("task:parent:created");
    expect(group).toMatchObject({
      kind: "bestOf",
      parentWorkspaceId: "parent",
      anchorId: "candidate-2",
      title: "Candidate 0",
      totalCount: 3,
    });
    expect(group?.displayMembers.map((member) => member.id)).toEqual([
      "candidate-0",
      "candidate-1",
      "candidate-2",
    ]);
    expect(result.groupsByStorageKey.size).toBe(1);
  });

  test("counts no completions for created best-of candidates, whose turns the row cannot show", () => {
    // A created candidate's turn status lives in its creator's handle records, not on its row,
    // so the group cannot tell a finished candidate from a failed one: it claims no count.
    const candidates = [0, 1, 2].map((index) => ({
      ...createWorkspace(`candidate-${index}`, {
        bestOf: { groupId: "created", index, total: 3 },
      }),
      creatorWorkspaceId: "parent",
    }));
    const subAgents = [0, 1].map((index) =>
      createWorkspace(`child-${index}`, {
        parentWorkspaceId: "parent",
        taskStatus: "reported",
        bestOf: { groupId: "spawned", index, total: 2 },
      })
    );
    const rows = [parent, ...candidates, ...subAgents];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });

    expect(result.groupsByStorageKey.get("task:parent:created")?.completedCount).toBeNull();
    expect(result.groupsByStorageKey.get("task:parent:spawned")?.completedCount).toBe(2);
  });

  test("keys a sub-agent best-of group on its parent whether or not it names a creator", () => {
    const legacy = createWorkspace("legacy", {
      parentWorkspaceId: "parent",
      taskStatus: "running",
      bestOf: { groupId: "bg", index: 0, total: 2 },
    });
    const current = {
      ...createWorkspace("current", {
        parentWorkspaceId: "parent",
        taskStatus: "running",
        bestOf: { groupId: "bg", index: 1, total: 2 },
      }),
      creatorWorkspaceId: "parent",
    };
    const rows = [parent, legacy, current];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });

    expect([...result.groupsByStorageKey.keys()]).toEqual(["task:parent:bg"]);
    expect(result.memberGroupStorageKeyByWorkspaceId.get("legacy")).toBe("task:parent:bg");
    expect(result.memberGroupStorageKeyByWorkspaceId.get("current")).toBe("task:parent:bg");
  });

  test("excludes members that spawned their own sub-agents (leaf-only rule)", () => {
    const member = workflowChild("member", "wfr_alpha");
    const grandchild = createWorkspace("grandchild", { parentWorkspaceId: "member" });
    const rows = [parent, member, grandchild];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });

    expect(result.groupsByStorageKey.size).toBe(0);
  });

  test.each(["creatorWorkspaceId", "sourceWorkspaceId"] as const)(
    "keeps a member with a nested workspace visible (%s)",
    (link) => {
      const member = workflowChild("member", "wfr_alpha");
      const target = { ...createWorkspace("target"), [link]: "member" };
      const rows = [parent, member, target];

      const result = computeSidebarTaskGroups({ rows, allRows: rows });

      expect(result.groupsByStorageKey.size).toBe(0);
    }
  );

  test("splits a group's members into the given rows and the finished rest", () => {
    const done = workflowChild("done", "wfr_alpha", { taskStatus: "reported" });
    const running = workflowChild("running", "wfr_alpha", { taskStatus: "running" });

    const { groupsByStorageKey } = computeSidebarTaskGroups({
      rows: [parent, running],
      allRows: [parent, done, running],
    });
    expect(groupsByStorageKey.get("workflow:parent:wfr_alpha")).toMatchObject({
      hasActiveMember: true,
      totalCount: 2,
      displayMembers: [running],
      finishedMembers: [done],
    });
  });

  test("counts reawakened grouped children by continuation state before retained reports", () => {
    const running = workflowChild("reawakened-running", "wfr_reawakened", {
      taskStatus: "reported",
      taskExecutionStatus: "running",
    });
    const queued = workflowChild("reawakened-queued", "wfr_reawakened", {
      taskStatus: "reported",
      taskExecutionStatus: "queued",
    });
    const rows = [parent, running, queued];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });
    const group = result.groupsByStorageKey.get("workflow:parent:wfr_reawakened");

    expect(group).toMatchObject({
      runningCount: 1,
      queuedCount: 1,
      completedCount: 0,
      hasActiveMember: true,
    });
  });

  test("counts queued members as active so new runs default to expanded", () => {
    const queued = workflowChild("queued", "wfr_alpha", { taskStatus: "queued" });
    const rows = [parent, queued];

    const result = computeSidebarTaskGroups({ rows, allRows: rows });
    const group = result.groupsByStorageKey.get("workflow:parent:wfr_alpha");

    expect(group?.queuedCount).toBe(1);
    expect(group?.hasActiveMember).toBe(true);
  });
});

describe("workflow group session stickiness", () => {
  test("collectActiveWorkflowGroupKeys reports runs with non-terminal members only", () => {
    const running = workflowChild("running", "wfr_alpha", { taskStatus: "running" });
    const done = workflowChild("done", "wfr_beta", { taskStatus: "reported" });
    const queued = workflowChild("queued", "wfr_gamma", { taskStatus: "queued" });

    const keys = collectActiveWorkflowGroupKeys([parent, running, done, queued]);

    expect(keys.has("workflow:parent:wfr_alpha")).toBe(true);
    expect(keys.has("workflow:parent:wfr_beta")).toBe(false);
    expect(keys.has("workflow:parent:wfr_gamma")).toBe(true);
  });

  test("retains workflow groups for reawakened children before consulting retained reports", () => {
    const running = workflowChild("reawakened-running", "wfr_running", {
      taskStatus: "reported",
      taskExecutionStatus: "running",
    });
    const queued = workflowChild("reawakened-queued", "wfr_queued", {
      taskStatus: "reported",
      taskExecutionStatus: "queued",
    });

    const keys = collectActiveWorkflowGroupKeys([parent, running, queued]);

    expect(keys.has("workflow:parent:wfr_running")).toBe(true);
    expect(keys.has("workflow:parent:wfr_queued")).toBe(true);
  });
});
