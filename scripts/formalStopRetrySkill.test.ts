import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// Keeps the formal-stop-retry skill's code map true to src/ (.xum/skills/formal-stop-retry).
// `make formal-check` never reads src/, so a renamed function or a new caller of an arm or latch
// entry point leaves the model silently behind the code. These checks replace the skill's prose
// rules about citations, the sync line and new callers.
const ROOT = path.resolve(import.meta.dir, "..");
const SKILL_DIR = path.join(ROOT, ".xum/skills/formal-stop-retry");
const SKILL = readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
const MODEL = readFileSync(path.join(SKILL_DIR, "StopRetry.tla"), "utf8");

function tracked(...patterns: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((file) => file.length > 0 && existsSync(path.join(ROOT, file)));
}

/** The skill's prose: no frontmatter, no code fences, lines joined. */
function skillProse(source: string): string {
  return source
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\s+/g, " ");
}

/** The model's comments, joined into one text so a name wrapped across lines stays whole. */
function modelComments(source: string): string {
  return source
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(?:\\\*|\(\*)(.*?)(?:\*\))?\s*$/.exec(line);
      return match ? [match[1]] : [];
    })
    .join(" ")
    .replace(/\s+/g, " ");
}

/** The skill and model texts, each with a label for failure messages. */
function texts(skill: string, model: string): [string, string][] {
  return [
    ["SKILL.md", skillProse(skill)],
    ["StopRetry.tla", modelComments(model)],
  ];
}

function backticked(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

const PRODUCTION_SOURCES = tracked("src/*.ts", "src/*.tsx").filter(
  (file) => !/\.(test|stories)\.tsx?$/.test(file)
);
const SOURCE_TEXT = PRODUCTION_SOURCES.map((file) =>
  readFileSync(path.join(ROOT, file), "utf8")
).join("\n");
// The model and check.sh without their comments, which cite src/ names and must not vouch for
// them.
const MODEL_CODE = MODEL.replace(/\(\*[\s\S]*?\*\)/g, "").replace(/\\\*.*$/gm, "");
const CHECK_CODE = readFileSync(path.join(SKILL_DIR, "check.sh"), "utf8").replace(/^\s*#.*$/gm, "");
const KNOWN_WORDS = new Set(
  [SOURCE_TEXT, MODEL_CODE, CHECK_CODE].flatMap((text) => text.match(/[A-Za-z_$][\w$]*/g) ?? [])
);

/** Why a cited name is unknown, or null when it exists. */
function missingName(name: string, sourceText: string, words: Set<string>): string | null {
  const pathMatch = /^((?:src|tests)\/[\w./-]+|[\w.-]+\.(?:tsx?|cfg|tla|sh))$/.exec(name);
  if (pathMatch) {
    if (name.includes("/")) {
      const found = ["", ".ts", ".tsx"].some((ext) => existsSync(path.join(ROOT, name + ext)));
      return found ? null : "no such file";
    }
    const found =
      existsSync(path.join(SKILL_DIR, name)) ||
      tracked("src").some((file) => file.endsWith(`/${name}`));
    return found ? null : "no such file";
  }
  // `name`, `Class.method`, `call(arg)` or `key: value`: every part of the name must exist.
  const chain = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(.*\)|: .*)?$/.exec(name);
  if (chain) {
    const unknown = chain[1].split(".").filter((part) => !words.has(part));
    return unknown.length === 0 ? null : `no ${unknown.join(", ")} in src/ or the model`;
  }
  // Event names and folders such as `auto-retry-scheduled`.
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(name)) {
    return sourceText.includes(name) ? null : "not in src/";
  }
  return null; // Commands and prose, such as `make formal-check`.
}

function missingNames(skill: string, model: string, sourceText: string, words: Set<string>) {
  const missing: string[] = [];
  for (const [label, text] of texts(skill, model)) {
    const names = [...backticked(text), ...(text.match(/\bsrc\/[\w./-]+\.tsx?\b/g) ?? [])];
    for (const name of new Set(names)) {
      const why = missingName(name, sourceText, words);
      if (why != null) missing.push(`${label}: \`${name}\` (${why})`);
    }
  }
  return missing;
}

const TEST_TEXT = tracked("src/*.test.ts", "src/*.test.tsx")
  .map((file) => readFileSync(path.join(ROOT, file), "utf8"))
  .join("\n");

/** Quoted test titles (four or more words) that no test file under src/ holds. */
function missingTests(skill: string, model: string, testText: string): string[] {
  const missing: string[] = [];
  for (const [label, text] of texts(skill, model)) {
    for (const match of text.matchAll(/"([^"]+)"/g)) {
      const title = match[1];
      if (title.split(" ").length >= 4 && !testText.includes(title))
        missing.push(`${label}: "${title}"`);
    }
  }
  return missing;
}

/** `file:line` citations, which drift with every edit above the cited line. */
function lineCitations(skill: string, model: string): string[] {
  return texts(skill, model).flatMap(([label, text]) =>
    [...text.matchAll(/[\w./-]+\.(?:tsx?|jsx?):\d+|`:\d+`/g)].map(
      (match) => `${label}: ${match[0]}`
    )
  );
}

const SYNC_LINE = /^Model confirmed against the code in: .*$/gm;

/** Problems with the sync line, whose PR number the skill's diff recipe finds the sync commit by. */
function syncLineProblems(skill: string): string[] {
  const lines = skill.match(SYNC_LINE) ?? [];
  if (lines.length !== 1) return [`expected one sync line, found ${lines.length}`];
  return /^Model confirmed against the code in: #\d+$/.test(lines[0])
    ? []
    : // The recipe greps main's squash-merge titles for "(#1234)"; a branch SHA never lands on main.
      [`write the PR number that confirmed the model ("#1234"), not "${lines[0].split(": ")[1]}"`];
}

/** The arm and latch entry points: the model must have a step for every caller, or a gap entry. */
const ENTRY_POINTS: Record<string, (receiver: string) => boolean> = {
  handleStreamFailureForAutoRetry: () => true,
  handleStreamFailure: (receiver) => /(^|\.)retryManager$/.test(receiver),
  beginWorkspaceStop: () => true,
};

/** `file: enclosingFunction -> entryPoint` for every call of an entry point in `source`. */
function entryPointCallers(file: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const callers: string[] = [];
  const enclosingName = (node: ts.Node): string => {
    for (let current = node.parent; current != null; current = current.parent) {
      if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current)) && current.name)
        return current.name.getText(sourceFile);
      if (
        (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
        (ts.isVariableDeclaration(current.parent) || ts.isPropertyDeclaration(current.parent))
      )
        return current.parent.name.getText(sourceFile);
    }
    return "<top level>";
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const entry = node.expression.name.text;
      const receiver = node.expression.expression.getText(sourceFile);
      if (Object.hasOwn(ENTRY_POINTS, entry) && ENTRY_POINTS[entry](receiver))
        callers.push(`${file}: ${enclosingName(node)} -> ${entry}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return callers;
}

function unnamedCallers(sources: [string, string][], skill: string, model: string): string[] {
  const named = new Set(texts(skill, model).flatMap(([, text]) => backticked(text)));
  return sources
    .flatMap(([file, source]) => entryPointCallers(file, source))
    .filter((caller) => !named.has(caller.split(": ")[1].split(" -> ")[0]));
}

const NODE_SOURCES: [string, string][] = PRODUCTION_SOURCES.filter((file) =>
  file.startsWith("src/node/")
).flatMap((file): [string, string][] => {
  const source = readFileSync(path.join(ROOT, file), "utf8");
  return Object.keys(ENTRY_POINTS).some((entry) => source.includes(entry)) ? [[file, source]] : [];
});

describe("formal-stop-retry skill", () => {
  test("cites functions, not line numbers", () => {
    expect(lineCitations(SKILL, MODEL)).toEqual([]);
    expect(lineCitations("see `agentSession.ts:3554`", "")).toEqual([
      "SKILL.md: agentSession.ts:3554",
    ]);
  });

  test("every function, file and event it names exists", () => {
    // A rename in src/ or a typo in the skill: cite the current name.
    expect(missingNames(SKILL, MODEL, SOURCE_TEXT, KNOWN_WORDS)).toEqual([]);
    expect(missingNames("`resumeStreamRenamed`, `src/node/gone.ts`", "", "", KNOWN_WORDS)).toEqual([
      "SKILL.md: `resumeStreamRenamed` (no resumeStreamRenamed in src/ or the model)",
      "SKILL.md: `src/node/gone.ts` (no such file)",
    ]);
  });

  test("every test it quotes exists", () => {
    expect(missingTests(SKILL, MODEL, TEST_TEXT)).toEqual([]);
    expect(missingTests('("a Stop that no test pins")', "", TEST_TEXT)).toEqual([
      'SKILL.md: "a Stop that no test pins"',
    ]);
  });

  test("the sync line names the PR that confirmed the model", () => {
    expect(syncLineProblems(SKILL)).toEqual([]);
    expect(syncLineProblems("Model confirmed against the code in: 1a322ed82")).toHaveLength(1);
  });

  test("every caller of an arm or latch entry point is named in the skill or the model", () => {
    // A new caller can arm a retry or take the stop latch on a path the model has no step for.
    // Model it in StopRetry.tla (and its row in SKILL.md), or add it to the model's gaps with why
    // that is safe.
    expect(NODE_SOURCES.length).toBeGreaterThan(0);
    expect(unnamedCallers(NODE_SOURCES, SKILL, MODEL)).toEqual([]);
    const newCaller =
      "class A { async rearm() { await this.handleStreamFailureForAutoRetry(e); } }";
    expect(unnamedCallers([["a.ts", newCaller]], SKILL, MODEL)).toEqual([
      "a.ts: rearm -> handleStreamFailureForAutoRetry",
    ]);
  });
});
