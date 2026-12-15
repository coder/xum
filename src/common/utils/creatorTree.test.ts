import { describe, expect, test } from "bun:test";
import {
  buildCreatorTree,
  creatorDepthOf,
  creatorRootOf,
  isCreatorDescendant,
  listCreatorDescendants,
} from "./creatorTree";

describe("buildCreatorTree", () => {
  test("a created workspace and a legacy sub-agent both sit under their creator", () => {
    const tree = buildCreatorTree([
      { id: "root" },
      { id: "created", creatorWorkspaceId: "root" },
      { id: "legacy-sub-agent", parentWorkspaceId: "created" },
      { id: "sub-agent", parentWorkspaceId: "root", creatorWorkspaceId: "root" },
    ]);

    expect(creatorDepthOf(tree, "root")).toBe(0);
    expect(creatorDepthOf(tree, "created")).toBe(1);
    expect(creatorDepthOf(tree, "legacy-sub-agent")).toBe(2);
    expect(creatorRootOf(tree, "legacy-sub-agent")).toBe("root");
    expect(isCreatorDescendant(tree, "root", "legacy-sub-agent")).toBe(true);
    expect(isCreatorDescendant(tree, "created", "sub-agent")).toBe(false);
    expect(listCreatorDescendants(tree, "root")).toEqual([
      { id: "created", creatorId: "root", subtreeId: "created" },
      { id: "sub-agent", creatorId: "root", subtreeId: "sub-agent" },
      { id: "legacy-sub-agent", creatorId: "created", subtreeId: "created" },
    ]);
  });

  test("a creator that is not listed, the row itself or a cycle reads as top level", () => {
    const tree = buildCreatorTree([
      { id: "orphan", creatorWorkspaceId: "removed" },
      { id: "self", creatorWorkspaceId: "self" },
      { id: "a", creatorWorkspaceId: "b" },
      { id: "b", parentWorkspaceId: "a" },
      { id: "under-cycle", creatorWorkspaceId: "a" },
    ]);

    for (const id of ["orphan", "self", "a", "b"]) {
      expect(creatorDepthOf(tree, id)).toBe(0);
      expect(creatorRootOf(tree, id)).toBe(id);
    }
    // A row that only points into a cycle still nests under the cycle member it names.
    expect(creatorDepthOf(tree, "under-cycle")).toBe(1);
    expect(listCreatorDescendants(tree, "a").map((entry) => entry.id)).toEqual(["under-cycle"]);
    expect(listCreatorDescendants(tree, "b")).toEqual([]);
  });

  test("the creator field wins over the parent, and malformed values name no creator", () => {
    const tree = buildCreatorTree([
      { id: "creator" },
      { id: "parent" },
      { id: "both", creatorWorkspaceId: "creator", parentWorkspaceId: "parent" },
      { id: "malformed", creatorWorkspaceId: 42, parentWorkspaceId: "" },
    ]);

    expect(tree.creatorById.get("both")).toBe("creator");
    expect(tree.creatorById.has("malformed")).toBe(false);
  });

  test("the first row of a repeated id decides its creator", () => {
    const tree = buildCreatorTree([
      { id: "root" },
      { id: "dup" },
      { id: "dup", creatorWorkspaceId: "root" },
    ]);

    expect(creatorDepthOf(tree, "dup")).toBe(0);
    expect(listCreatorDescendants(tree, "root")).toEqual([]);
  });
});
