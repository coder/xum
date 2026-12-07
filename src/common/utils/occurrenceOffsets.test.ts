import { describe, expect, it } from "bun:test";

import { findOccurrenceOffsets, occurrenceOffsets } from "./occurrenceOffsets";

describe("findOccurrenceOffsets", () => {
  it.each([
    ["a single occurrence", "alpha beta gamma", "beta", [6]],
    ["no occurrence", "alpha", "missing", []],
    ["an occurrence that is the whole content", "abc", "abc", [0]],
    ["a needle longer than the content", "abc", "abcd", []],
    ["an empty content", "", "a", []],
    ["occurrences that overlap by one unit", "aaaa", "aa", [0, 1, 2]],
    ["a periodic needle that overlaps itself", "abababab", "abab", [0, 2, 4]],
    ["a border shorter than the period", "aabaabaaab", "aabaaab", [3]],
    ["a long run of one letter", "a".repeat(8), "a".repeat(5), [0, 1, 2, 3]],
    ["a needle that holds a newline", "x\ny\nx\ny", "\ny", [1, 5]],
    ["code units of a surrogate pair", "\u{1F642}\u{1F642}", "\uD83D", [0, 2]],
  ])("finds %s", (_label, content, needle, expected) => {
    expect(findOccurrenceOffsets(content, needle)).toEqual(expected);
  });

  // An empty needle would match at every offset, and the callers refuse it first.
  it("refuses an empty needle", () => {
    expect(() => findOccurrenceOffsets("abc", "")).toThrow("needle must not be empty");
    expect(() => findOccurrenceOffsets("", "")).toThrow("needle must not be empty");
  });
});

describe("occurrenceOffsets", () => {
  it("finds the same offsets in UTF-16 units as in the string they spell", () => {
    const content = "abababab\u{1F642}ab";
    const units = Uint16Array.from({ length: content.length }, (_, index) =>
      content.charCodeAt(index)
    );

    expect([...occurrenceOffsets(units, "abab")]).toEqual(findOccurrenceOffsets(content, "abab"));
    expect([...occurrenceOffsets(units, "\uDE42a")]).toEqual([9]);
  });
});
