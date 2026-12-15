import { describe, expect, test } from "bun:test";
import {
  descendantWalkFrom,
  isDescendantAgentTaskUsingParentById,
  MAX_PARENT_CHAIN_HOPS,
  parentChainOf,
  type AgentTaskIndex,
} from "@/node/services/agentTaskIndex";

/** An index of parent links alone; the walks read nothing else. */
function indexOf(parents: Record<string, string>): AgentTaskIndex {
  const parentById = new Map(Object.entries(parents));
  const childrenByParent = new Map<string, string[]>();
  for (const [child, parent] of parentById) {
    childrenByParent.set(parent, [...(childrenByParent.get(parent) ?? []), child]);
  }
  return { byId: new Map(), childrenByParent, parentById };
}

// Damaged config: a ↔ b form a cycle, s names itself, c hangs below the cycle, and chain-0 …
// chain-40 nest deeper than the walk's bound. A healthy tree (child → root) sits beside them.
const DEEP = MAX_PARENT_CHAIN_HOPS + 8;
const damaged = indexOf({
  child: "root",
  grandchild: "child",
  a: "b",
  b: "a",
  s: "s",
  c: "a",
  d: "c",
  ...Object.fromEntries(
    Array.from({ length: DEEP }, (_, i) => [
      `chain-${i}`,
      i === DEEP - 1 ? "top" : `chain-${i + 1}`,
    ])
  ),
});
const ids = [...new Set([...damaged.parentById.keys(), ...damaged.parentById.values()])];

/** The model: the parent links from `id`, up to the top or the first repeat, with no bound. */
function linksUp(id: string): string[] {
  const passed = [id];
  for (let next = damaged.parentById.get(id); next != null && !passed.includes(next); ) {
    passed.push(next);
    next = damaged.parentById.get(next);
  }
  return passed.slice(1);
}

describe("parentChainOf", () => {
  test("a healthy chain lists the parents nearest first up to the top-level workspace", () => {
    expect(parentChainOf(damaged.parentById, "grandchild")).toEqual({
      ancestors: ["child", "root"],
      end: { kind: "top_level" },
    });
  });

  test.each([
    ["a", ["b"], "a"],
    ["c", ["a", "b"], "a"],
    ["d", ["c", "a", "b"], "a"],
    ["s", [], "s"],
  ])("from %s, a chain into a cycle lists %p and ends back at %s", (start, ancestors, backTo) => {
    expect(parentChainOf(damaged.parentById, start)).toEqual({
      ancestors,
      end: { kind: "cycle", backTo },
    });
  });

  test("a chain deeper than any task tree stops at the bound", () => {
    const chain = parentChainOf(damaged.parentById, "chain-0");
    expect(chain.end).toEqual({ kind: "too_deep" });
    expect(chain.ancestors).toHaveLength(MAX_PARENT_CHAIN_HOPS);
  });

  test("for every workspace, the ancestors are the links up, each once, to the bound", () => {
    for (const id of ids) {
      expect(parentChainOf(damaged.parentById, id).ancestors).toEqual(
        linksUp(id).slice(0, MAX_PARENT_CHAIN_HOPS)
      );
    }
  });
});

describe("isDescendantAgentTaskUsingParentById", () => {
  test("for every pair, it is whether the ancestor is on the chain, and it never throws", () => {
    for (const taskId of ids) {
      const ancestors = linksUp(taskId).slice(0, MAX_PARENT_CHAIN_HOPS);
      for (const ancestorId of ids) {
        expect(isDescendantAgentTaskUsingParentById(damaged.parentById, ancestorId, taskId)).toBe(
          ancestors.includes(ancestorId)
        );
      }
    }
  });
});

describe("descendantWalkFrom", () => {
  /** Every task a walk from `start` reaches. */
  function walk(start: string): string[] {
    const descendants = descendantWalkFrom(damaged, start);
    const reached: string[] = [];
    const stack = descendants.childrenOf(start);
    for (let next = stack.pop(); next != null; next = stack.pop()) {
      reached.push(next);
      stack.push(...descendants.childrenOf(next));
    }
    return reached.sort();
  }

  // In a cycle each member is every other member's descendant. The walk cuts the cycle at the
  // start's own parent: a task is below the start when its links reach the start before any of
  // the start's ancestors.
  test("for every workspace, it reaches the tasks whose links reach it before its ancestors", () => {
    for (const start of ids) {
      const above = new Set(linksUp(start));
      const expected = ids.filter((id) => {
        const up = linksUp(id);
        const at = up.indexOf(start);
        return at >= 0 && !above.has(id) && up.slice(0, at).every((link) => !above.has(link));
      });
      expect(walk(start)).toEqual(expected.sort());
    }
  });

  test("from a cycle member it reaches the tree below, never its own parent", () => {
    expect(walk("b")).toEqual([]);
    expect(walk("a")).toEqual(["c", "d"]);
  });
});
