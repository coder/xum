import { expect, test } from "bun:test";
import { offeredAllowedTools, toggleToolInAllowlist } from "./toolAllowlist";

test("tool allowlist: enabling one tool keeps the others off when the list names a retired tool", () => {
  // The saved list predates the server dropping "old"; "b" and "c" are off.
  expect(toggleToolInAllowlist(["a", "old"], ["a", "b", "c"], "b", true)).toEqual([
    "a",
    "old",
    "b",
  ]);
});

test("tool allowlist: the restriction is dropped once every offered tool is allowed", () => {
  expect(toggleToolInAllowlist(["a", "old"], ["a", "b"], "b", true)).toBeUndefined();
  expect(toggleToolInAllowlist(["a"], ["a", "b"], "b", true)).toBeUndefined();
});

test("tool allowlist: switching off the first tool starts a list of the others", () => {
  expect(toggleToolInAllowlist(undefined, ["a", "b"], "a", false)).toEqual(["b"]);
  expect(toggleToolInAllowlist(undefined, ["a", "b"], "a", true)).toBeUndefined();
});

test("tool allowlist: enabling an already listed tool does not list it twice", () => {
  expect(toggleToolInAllowlist(["a", "a2"], ["a", "a2", "b"], "a", true)).toEqual(["a", "a2"]);
});

test("tool allowlist: an unloaded tool list never drops a restriction", () => {
  expect(toggleToolInAllowlist(["a", "b"], [], "a", false)).toEqual(["b"]);
});

test("tool allowlist: a retired name is not counted as an enabled tool", () => {
  expect(offeredAllowedTools(["a", "old"], ["a", "b"])).toEqual(["a"]);
  expect(offeredAllowedTools(undefined, ["a", "b"])).toEqual(["a", "b"]);
});
