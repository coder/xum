import { describe, expect, test } from "bun:test";
import type { ProjectConfig, ProjectsConfig, Workspace } from "@/common/types/project";
import { allScopeEntries, projectScopeOf } from "./historyIndexScope";

const workspace = (id: string, extra: Partial<Workspace> = {}): Workspace => ({
  path: `/w/${id}`,
  id,
  name: id,
  ...extra,
});

describe("projectScopeOf", () => {
  test("a multi-project workspace joins its first project; each scratch chat stands alone", () => {
    const projects: ProjectsConfig["projects"] = new Map<string, ProjectConfig>([
      ["/a", { workspaces: [workspace("a1")] }],
      ["/b", { workspaces: [workspace("b1")] }],
      [
        "_multi",
        {
          workspaces: [
            workspace("m", {
              projects: [
                { projectPath: "/b", projectName: "b" },
                { projectPath: "/a", projectName: "a" },
              ],
            }),
          ],
        },
      ],
      ["/scratch/s1", { workspaces: [workspace("s1", { path: "/scratch/s1", kind: "scratch" })] }],
      ["/scratch/s2", { workspaces: [workspace("s2", { path: "/scratch/s2", kind: "scratch" })] }],
    ]);
    const entries = allScopeEntries(projects, "/sessions");
    const scopeIds = (caller: string) =>
      projectScopeOf(entries, caller)
        ?.map((entry) => entry.workspaceId)
        .sort() ?? null;
    expect(scopeIds("a1")).toEqual(["a1"]);
    expect(scopeIds("b1")).toEqual(["b1", "m"]);
    expect(scopeIds("s1")).toEqual(["s1"]);
    expect(scopeIds("s2")).toEqual(["s2"]);
    expect(scopeIds("missing")).toBeNull();
  });
});
