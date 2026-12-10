import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// Replaces the AGENTS.md "Documentation Rules" prose: user docs live in docs/ and are reachable
// from docs.json navigation; developer notes are code comments, not free-floating Markdown.
const ROOT = path.resolve(import.meta.dir, "..");

function trackedFiles(...patterns: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file.length > 0);
}

// Places where Markdown is a format, not a stray note: package READMEs, the human-written RFCs,
// agent skills and prompts (loaded by Xum, Claude Code and CI), built-in agents and skills (shipped
// product content) and test fixtures.
const ALLOWED_MARKDOWN = [
  /(^|\/)README\.md$/,
  /(^|\/)CHANGELOG\.md$/,
  /^(AGENTS|CLAUDE)\.md$/,
  /^docs\//,
  /^rfc\//,
  /^\.(xum|agents|claude|github|design-sync)\//,
  /^src\/node\/builtin(Agents|Skills)\//,
  /(^|\/)fixtures?\//,
];

function collectNavPages(node: unknown, pages: Set<string>): void {
  if (typeof node === "string") {
    pages.add(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectNavPages(item, pages);
  } else if (node != null && typeof node === "object") {
    for (const value of Object.values(node)) collectNavPages(value, pages);
  }
}

describe("agent-facing docs layout", () => {
  test("Markdown files live only where Markdown is a format", () => {
    const stray = trackedFiles("*.md").filter(
      (file) => !ALLOWED_MARKDOWN.some((pattern) => pattern.test(file))
    );
    // Put developer notes in code comments next to the code they explain, user docs in docs/
    // (as .mdx, listed in docs.json), and plans in rfc/ or a proposed plan.
    expect(stray).toEqual([]);
  });

  test("every docs page is in docs.json navigation unless its frontmatter hides it", () => {
    const pages = new Set<string>();
    collectNavPages(JSON.parse(readFileSync(path.join(ROOT, "docs/docs.json"), "utf8")), pages);
    const unlisted = trackedFiles("docs/*.mdx", "docs/**/*.mdx").filter((file) => {
      const page = file.slice("docs/".length, -".mdx".length);
      const folder = page.endsWith("/index") ? page.slice(0, -"/index".length) : null;
      if (pages.has(page) || (folder != null && pages.has(folder))) return false;
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(readFileSync(path.join(ROOT, file), "utf8"));
      return !/^hidden:\s*true\s*$/m.test(frontmatter?.[1] ?? "");
    });
    expect(unlisted).toEqual([]);
  });
});
