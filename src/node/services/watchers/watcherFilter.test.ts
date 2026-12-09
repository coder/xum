import { expect, test } from "bun:test";

import { compileWatcherFilter, WATCHER_FILTER_LINE_MAX_CHARS } from "./watcherFilter";

function matcherOf(filter: string) {
  const compiled = compileWatcherFilter(filter);
  if ("error" in compiled) throw new Error(`${filter}: ${compiled.error}`);
  return compiled.matcher;
}

test("a filter that backtracks catastrophically in a RegExp tests a long line quickly", () => {
  const lines = [
    ...["a", ",", " "].map((char) => char.repeat(WATCHER_FILTER_LINE_MAX_CHARS) + "!"),
    "a".repeat(WATCHER_FILTER_LINE_MAX_CHARS - 1) + "!",
  ];
  for (const filter of [
    "^(a+)+$",
    "(a|a)*b",
    "(\\w+\\s?)+$",
    ".*.*.*=",
    "\\s*\\s*\\s*$",
    "a*a*a*a*a*b",
    "^a*a*a*a*a*a*b$",
    // 51 bytes that blocked Node for over 2 s on one line as a RegExp.
    `^${"a?".repeat(25)}a{25}b$`,
    // Near the instruction limit, with the line it costs most on.
    "(?:a?){332}a{332}!x",
    "^a*a*a{990}$",
    "^a?a?a*a*a{985}$",
    "^(?:a|a)(?:a|a)a*a*a{980}$",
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
  for (const filter of [
    "(a)\\1",
    "(?<w>a)\\k<w>",
    "(?=a)b",
    "(?<=a)b",
    "(?!a)",
    "(",
    "a{1001}",
    "(?:a?){1000}a{1000}",
    // Each took 1 to 5 s on a 4096-character line as a RegExp.
    "^a*a*a{1500}$",
    "^a?a?a*a*a{1000}$",
    "^(?:a|a)(?:a|a)a*a*a{1500}$",
  ]) {
    expect({ filter, refused: "error" in compileWatcherFilter(filter) }).toEqual({
      filter,
      refused: true,
    });
  }
});

test("an ordinary filter matches the lines a RegExp matches", () => {
  const lines = [
    "FAIL",
    "FAIL: x",
    "ERROR: disk",
    "an error, then it failed",
    "  FAIL test a",
    "ok 123",
    "ok",
    "fail",
  ];
  for (const filter of [
    "^FAIL$",
    "error|fail",
    "^(FAIL|ERROR):",
    "error.*failed",
    "^\\s*FAIL.*",
    "\\d{3}",
  ]) {
    const matcher = matcherOf(filter);
    const pattern = new RegExp(filter);
    expect({ filter, matched: lines.filter((line) => matcher.test(line)) }).toEqual({
      filter,
      matched: lines.filter((line) => pattern.test(line)),
    });
  }
});
