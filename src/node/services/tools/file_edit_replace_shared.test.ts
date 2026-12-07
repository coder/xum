import { test, expect } from "bun:test";
import { handleStringReplace } from "./file_edit_replace_shared";

test("file_edit_replace_string error includes agent note field", () => {
  const result = handleStringReplace(
    {
      path: "test.ts",
      old_string: "nonexistent",
      new_string: "replacement",
    },
    "some file content"
  );

  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error).toContain("old_string not found");
    expect(result.note).toBeDefined();
    expect(result.note).toContain("EDIT FAILED");
    expect(result.note).toContain("file was NOT modified");
  }
});

test("file_edit_replace_string ambiguous match error includes note", () => {
  const result = handleStringReplace(
    {
      path: "test.ts",
      old_string: "duplicate",
      new_string: "replacement",
    },
    "duplicate text with duplicate word"
  );

  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.note).toBeDefined();
    expect(result.note).toContain("EDIT FAILED");
    expect(result.note).toContain("file was NOT modified");
  }
});

// #2732: a miss caused only by whitespace (tabs vs spaces, trailing spaces) names the line of
// the near match in the agent note, so the model can copy the exact text. The edit stays exact.
test("file_edit_replace_string names the line of a whitespace-only mismatch", () => {
  const content =
    'package main\n\nfunc f() {\n\t\tif len(items) > 0 {  \n\t\t\tfmt.Println("x")\n\t\t}\n}\n';
  const result = handleStringReplace(
    {
      path: "file.go",
      old_string: '    if len(items) > 0 {\n      fmt.Println("x")\n',
      new_string: "replacement",
    },
    content
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).toMatch(/line 4\b/u);
});

test("file_edit_replace_string names no line when nothing matches even ignoring whitespace", () => {
  const result = handleStringReplace(
    { path: "file.go", old_string: "if len(other) > 0 {", new_string: "x" },
    "func f() {\n\tif len(items) > 0 {\n\t}\n}\n"
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/line \d+/u);
});

test.each([
  ["has no whitespace", "fooBar", "x = fooBaz\n"],
  ["matches twice when whitespace is ignored", "a  =  1", "a = 1\nb = 2\na =1\n"],
  [
    "is too long to search",
    Array.from({ length: 201 }, (_, i) => `t${i}`).join("  "),
    Array.from({ length: 201 }, (_, i) => `t${i}`).join(" "),
  ],
])("file_edit_replace_string names no line when old_string %s", (_name, oldString, content) => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: oldString, new_string: "x" },
    content
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/line \d+/u);
});

test("file_edit_replace_string replace_count=2 with new_string containing old_string replaces both original sites", () => {
  const result = handleStringReplace(
    {
      path: "test.ts",
      old_string: "old",
      new_string: "XoldY",
      replace_count: 2,
    },
    "AoldB-oldC"
  );

  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.newContent).toBe("AXoldYB-XoldYC");
    expect(result.metadata.edits_applied).toBe(2);
  }
});

test("file_edit_replace_string replace_count=-1 with new_string containing old_string replaces all sites", () => {
  const result = handleStringReplace(
    {
      path: "test.ts",
      old_string: "old",
      new_string: "XoldY",
      replace_count: -1,
    },
    "AoldB-oldC-oldD"
  );

  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.newContent).toBe("AXoldYB-XoldYC-XoldYD");
    expect(result.metadata.edits_applied).toBe(3);
  }
});

test("file_edit_replace_string replace_count=2 with non-overlapping strings replaces first two occurrences", () => {
  const result = handleStringReplace(
    {
      path: "test.ts",
      old_string: "foo",
      new_string: "bar",
      replace_count: 2,
    },
    "foo one foo two foo three"
  );

  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.newContent).toBe("bar one bar two foo three");
    expect(result.metadata.edits_applied).toBe(2);
  }
});

// A count of 1 asks for one place, so a copy that overlaps the first is a second place.
test("file_edit_replace_string refuses an old_string that overlaps a second copy of itself", () => {
  const result = handleStringReplace({ path: "f.txt", old_string: "aa", new_string: "b" }, "aaa\n");

  expect(result.success).toBe(false);
});

test("file_edit_replace_string counts copies without overlap for replace_count above 1", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: "aa", new_string: "b", replace_count: 2 },
    "aaaaa\n"
  );

  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.newContent).toBe("bba\n");
    expect(result.metadata.edits_applied).toBe(2);
  }
});

test("file_edit_replace_string names no line when two near matches overlap", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: "a a", new_string: "x" },
    "x\naaa\n"
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/line \d+/u);
});

test("file_edit_replace_string names the line of a near match that starts with an emoji", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: "😀\tok", new_string: "x" },
    "a\n😀 ok\n"
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).toMatch(/line 2\b/u);
});

// The model picks old_string's size, so matching must not build anything in proportion to it: a
// pattern with one group per line break took hundreds of megabytes at 200 000 breaks.
test("file_edit_replace_string refuses an old_string of 200 000 line breaks", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: "\n".repeat(200_000), new_string: "x" },
    "a\nb\n"
  );

  expect(result.success).toBe(false);
});

test("file_edit_replace_string names the line of a near match that holds a 50 000-character word", () => {
  const word = "x".repeat(50_000);
  const result = handleStringReplace(
    { path: "f.txt", old_string: `${word}\ty`, new_string: "z" },
    `a\n${word} y\n`
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).toMatch(/line 2\b/u);
});

test("file_edit_replace_string names no line for a word of old_string that the file splits", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: "$1$$", new_string: "z" },
    "group $1 $$\n"
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/\bline \d/u);
});

// Codex security review: a crafted file can hold a copy of the needle's letters at nearly every
// character. Before the step budget, this file cost 0.3 s and named the line.
test("file_edit_replace_string names no line when the near match lies past the hint's step budget", () => {
  const letters = `aa${" a".repeat(199)}`;
  const words = Array<string>(500_000).fill("a").join(" ");
  const result = handleStringReplace(
    { path: "f.txt", old_string: letters.replaceAll(" ", "\t"), new_string: "z" },
    `${words}\n${letters}\n`
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/\bline \d/u);
});

// The search stops at the second near match: before, it held an offset for each of a million
// copies (62 MiB).
test("file_edit_replace_string names no line for a needle with two near matches in a megabyte of one letter", () => {
  const result = handleStringReplace(
    { path: "f.txt", old_string: Array<string>(200).fill("a").join("\t"), new_string: "z" },
    "a".repeat(1024 * 1024)
  );

  expect(result.success).toBe(false);
  if (!result.success) expect(result.note).not.toMatch(/\bline \d/u);
});
