import { expect, test } from "bun:test";

import { compileWatcherFilter, WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";

function matcherOf(filter: string) {
  const compiled = compileWatcherFilter(filter);
  if ("error" in compiled) throw new Error(`${filter}: ${compiled.error}`);
  return compiled.matcher;
}

test("a filter that backtracks catastrophically in a RegExp tests a long line quickly", () => {
  const lines = [
    ...["a", ",", " "].map((char) => char.repeat(WATCHER_FILTER_LINE_MAX_CHARS * 4) + "!"),
    "a".repeat(WATCHER_FILTER_LINE_MAX_CHARS - 1) + "!",
  ];
  for (const filter of [
    "^(a+)+$",
    "(\\w+\\s?)+$",
    "a*a*a*a*a*b",
    `^${"a?".repeat(25)}a{25}b$`,
    "(?:a?){332}a{332}!x",
  ]) {
    const matcher = matcherOf(filter);
    for (const line of lines) {
      const startedAt = performance.now();
      matcher.test(line);
      expect({ filter, slow: performance.now() - startedAt >= 100 }).toEqual({
        filter,
        slow: false,
      });
    }
  }
});

test("a filter outside RE2 syntax or past the instruction limit is refused", () => {
  for (const filter of ["(a)\\1", "(?=a)b", "(?<=a)b", "(", "(?:a?){1000}a{1000}"]) {
    expect({ filter, refused: "error" in compileWatcherFilter(filter) }).toEqual({
      filter,
      refused: true,
    });
  }
});

test("an ordinary filter matches the lines a RegExp matches", () => {
  const lines = ["FAIL", "FAIL: x", "ERROR: disk", "an error, then it failed", "ok 123", "fail"];
  for (const filter of ["^FAIL$", "error|fail", "^(FAIL|ERROR):", "error.*failed", "\\d{3}"]) {
    const pattern = new RegExp(filter);
    expect({ filter, matched: lines.filter((line) => matcherOf(filter).test(line)) }).toEqual({
      filter,
      matched: lines.filter((line) => pattern.test(line)),
    });
  }
});

test("only the head of a long line is tested", () => {
  const matcher = matcherOf("DONE");
  expect(matcher.test("x".repeat(WATCHER_FILTER_LINE_MAX_CHARS - 4) + "DONE")).toBe(true);
  expect(matcher.test("x".repeat(WATCHER_FILTER_LINE_MAX_CHARS) + "DONE")).toBe(false);
});
