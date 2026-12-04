import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// The verify-xum skill's Markdown: every feature file (features/*.md) has the shape agents read a
// recipe in, the index links every feature file, relative links and anchors resolve (also the
// dev-server and dev-desktop sandbox skills', which point into this skill), and code is
// cited by file and symbol, because line numbers drift (two did, by 5 lines). Replaces the
// "Feature entry contract" prose that features/README.md had.
const SKILL_DIR = path.resolve(import.meta.dir, "../.xum/skills/verify-xum");
const FEATURES_DIR = path.join(SKILL_DIR, "features");
const POINTING_SKILLS = ["dev-server-sandbox", "dev-desktop-sandbox"];
const RECIPE_SECTIONS = [
  "Sub-features",
  "How to get to it (user POV)",
  "Driving it with agent-browser",
  "Gotchas",
];

function featureFiles(): string[] {
  return readdirSync(FEATURES_DIR)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .sort();
}

function skillDocs(): string[] {
  return ["SKILL.md", ...readdirSync(FEATURES_DIR).map((file) => `features/${file}`)];
}

// GitHub's heading anchors: lowercase, punctuation dropped, spaces as hyphens.
function headingSlugs(text: string): string[] {
  return proseLines(text)
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) =>
      line
        .replace(/^#+ /, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s/g, "-")
    );
}

// Lines outside fenced code blocks: a `# comment` in a bash block is not a heading.
function proseLines(text: string): string[] {
  let inFence = false;
  return text.split("\n").filter((line) => {
    if (line.startsWith("```")) inFence = !inFence;
    return !inFence && !line.startsWith("```");
  });
}

function sectionBody(lines: string[], heading: string): string[] {
  const start = lines.indexOf(heading);
  if (start === -1) return [];
  const end = lines.findIndex((line, i) => i > start && /^#{1,2} /.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

function shapeProblems(file: string, text: string): string[] {
  const lines = proseLines(text);
  const problems: string[] = [];
  const h1s = lines.filter((line) => line.startsWith("# "));
  if (h1s.length !== 1 || lines.find((line) => line.trim() !== "") !== h1s[0]) {
    problems.push(`${file}: start with one H1 title (# <Feature>) and have no other H1`);
  }
  const intro = sectionBody(lines, h1s[0] ?? "")
    .join("\n")
    .trim();
  if (intro === "" || /\n\s*\n/.test(intro)) {
    problems.push(`${file}: put exactly one paragraph on the user-visible behavior under the H1`);
  }
  const h2s = lines.filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
  if (JSON.stringify(h2s) !== JSON.stringify(RECIPE_SECTIONS)) {
    problems.push(
      `${file}: has the H2 sections [${h2s.join(" | ")}], but a recipe has exactly [${RECIPE_SECTIONS.join(" | ")}] in that order`
    );
  }
  const driving = sectionBody(lines, "## Driving it with agent-browser").find(
    (line) => line.trim() !== ""
  );
  if (driving !== "Preconditions:") {
    problems.push(
      `${file}: start "Driving it with agent-browser" with a "Preconditions:" line, then pair each user action with its command and observable result`
    );
  }
  return problems;
}

describe("verify-xum feature map", () => {
  test("each feature file is an H1, one paragraph, then the four recipe sections in order", () => {
    const problems = featureFiles().flatMap((file) =>
      shapeProblems(file, readFileSync(path.join(FEATURES_DIR, file), "utf8"))
    );
    expect(problems).toEqual([]);
  });

  test("the index's Features list links every feature file and nothing else", () => {
    const readme = proseLines(readFileSync(path.join(FEATURES_DIR, "README.md"), "utf8"));
    const linked = sectionBody(readme, "## Features")
      .flatMap((line) => [...line.matchAll(/\]\(\.\/([^)#]+\.md)\)/g)].map((match) => match[1]))
      .sort();
    expect(linked).toEqual(featureFiles());
  });

  // The sandbox skills point into this skill's Threat model instead of repeating it.
  test("every relative link of the skill, and of the sandbox skills, names a file and a heading in it", () => {
    const docs = [...skillDocs(), ...POINTING_SKILLS.map((skill) => `../${skill}/SKILL.md`)];
    const broken = docs.flatMap((doc) => {
      const text = readFileSync(path.join(SKILL_DIR, doc), "utf8");
      return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
        .map((match) => match[1])
        .filter((link) => !/^[a-z]+:/.test(link))
        .filter((link) => {
          const [file, anchor] = link.split("#");
          const target =
            file === "" ? path.join(SKILL_DIR, doc) : path.join(SKILL_DIR, path.dirname(doc), file);
          if (!existsSync(target)) return true;
          return anchor != null && !headingSlugs(readFileSync(target, "utf8")).includes(anchor);
        })
        .map((link) => `${doc}: ${link}`);
    });
    expect(broken).toEqual([]);
  });

  test("the skill cites code by file and symbol, never by line number", () => {
    const lineRefs = skillDocs().flatMap((doc) =>
      [
        ...readFileSync(path.join(SKILL_DIR, doc), "utf8").matchAll(
          /[\w./-]+\.(?:tsx?|m?js|cjs|sh|css|json):\d+/g
        ),
      ].map((match) => `${doc}: ${match[0]} (name the function or component instead)`)
    );
    expect(lineRefs).toEqual([]);
  });
});
