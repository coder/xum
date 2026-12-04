import { expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import ts from "typescript";

// Exact-step repros may run on the host (no model picks an action there), and the host pause
// (hostPause.ts, #5714) relies on that. A repro that takes the `agent` fixture lets a model pick
// actions. The user allowed that (a repro can state the bug as a story), but only with the
// `agent` tag on each of its tests: the free runs (`make test-bugbash-repros`, the sandbox repro
// job) pass `--exclude-tag agent`, so no such test runs where e2e.config.ts gives no model.
const REPROS = path.join(import.meta.dir, "repros");

/** Why a test file lets a model pick actions, or null. */
function modelDriven(source: string): string | null {
  for (const match of source.matchAll(/\(\s*\{([^}]*)\}\s*\)\s*=>/g))
    if (match[1].split(",").some((name) => name.trim().split(/[\s:=]/)[0] === "agent"))
      return "takes the agent fixture";
  if (/\bagent\s*\.\s*\w+\s*\(/.test(source)) return "calls agent.*";
  return null;
}

test("the rule catches a suite that drives flows with agent.act", () => {
  const suite = fs.readFileSync(path.join(import.meta.dir, "mcpapps/mcp-apps.e2e.ts"), "utf8");
  expect(modelDriven(suite)).not.toBeNull();
  expect(modelDriven("test('x', async ({ screen, agent: a }) => {})")).toBe(
    "takes the agent fixture"
  );
});

/**
 * Whether every test in the file has the `agent` tag. It reads the TypeScript syntax tree, not
 * the text, because text scans kept matching a tag outside the test's own options (a comment,
 * a helper, the title: three Codex findings on #7006). Each `test(...)` call must have an object
 * literal as its second argument, with a `tags` array literal that holds the string "agent".
 * Anything else, such as tags from a variable, counts as untagged.
 */
function agentTagged(source: string): boolean {
  const file = ts.createSourceFile("repro.e2e.ts", source, ts.ScriptTarget.Latest, true);
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "test"
    )
      calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const tagged = (call: ts.CallExpression) => {
    const options = call.arguments[1];
    if (options == null || !ts.isObjectLiteralExpression(options)) return false;
    // A spread can overwrite `tags` at run time, so it counts as untagged. Of several `tags`
    // keys, the last one wins, as in JavaScript.
    if (options.properties.some(ts.isSpreadAssignment)) return false;
    const tags = options.properties
      .filter(
        (property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
          property.name.text === "tags"
      )
      .at(-1)?.initializer;
    return (
      tags != null &&
      ts.isArrayLiteralExpression(tags) &&
      tags.elements.some((element) => ts.isStringLiteralLike(element) && element.text === "agent")
    );
  };
  return calls.length > 0 && calls.every(tagged);
}

test("the agent tag must cover every test of a model-driven file", () => {
  const tagged = 'test("x", { tags: ["bugbash", "agent"] }, async ({ agent }) => {});';
  const untagged = 'test("y", { tags: ["bugbash"] }, async ({ agent }) => {});';
  expect(agentTagged(tagged)).toBe(true);
  expect(agentTagged(untagged)).toBe(false);
  expect(agentTagged(`${tagged}\n${untagged}`)).toBe(false);
  expect(agentTagged('test("x", { tags: TAGS }, async ({ agent }) => {});')).toBe(false);
  // A tag outside the test call does not count (Codex review of #7006).
  expect(agentTagged(`// tags: ["agent"]\n${untagged}`)).toBe(false);
  expect(agentTagged(`const opts = { tags: ["agent"] };\n${untagged}`)).toBe(false);
  expect(agentTagged(`/* tags: ["agent"] */ ${untagged}`)).toBe(false);
  expect(agentTagged(`${tagged}\nconst ok = /x/.test("x");`)).toBe(true);
  expect(agentTagged('test("x", { tags: ["agent"], ...opts }, async ({ agent }) => {});')).toBe(
    false
  );
  expect(agentTagged('test("x", { tags: ["agent"], tags: ["bugbash"] }, async () => {});')).toBe(
    false
  );
  expect(
    agentTagged('test(\'tags: ["agent"]\', { tags: ["bugbash"] }, async ({ agent }) => {});')
  ).toBe(false);
});

// Every model-driven test file under `dir` that does not tag each of its tests `agent`.
// Recursive, like the runner's tests glob (e2e.config.ts).
function modelDrivenFiles(dir: string): string[] {
  const files = fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".e2e.ts"));
  expect(files.length).toBeGreaterThan(0);
  return files.flatMap((name) => {
    const source = fs.readFileSync(path.join(dir, name), "utf8");
    const why = modelDriven(source);
    return why == null || agentTagged(source) ? [] : [`${name}: ${why}`];
  });
}

test("the scan finds a model-driven repro in a nested folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xbb-repro-rules-"));
  try {
    fs.mkdirSync(path.join(dir, "group"));
    fs.writeFileSync(path.join(dir, "group/x.e2e.ts"), "test('x', async ({ agent }) => {})");
    fs.writeFileSync(
      path.join(dir, "group/tagged.e2e.ts"),
      "test('y', { tags: ['bugbash', 'agent'] }, async ({ agent }) => {})"
    );
    expect(modelDrivenFiles(dir)).toEqual([
      `${path.join("group", "x.e2e.ts")}: takes the agent fixture`,
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no repro lets a model pick actions without the agent tag", () => {
  expect(modelDrivenFiles(REPROS)).toEqual([]);
});

// The tags that the repro runs select on (Makefile test-bugbash-repros, test-stories): a repro's
// tags pick the app AI it runs against and whether a free run includes it.
const LANE_TAGS = new Set(["bugbash", "mock-only", "known-failure", "agent", "tools-on"]);

/** The string list a `tags` initializer names: a literal array, or a file-level const array. */
function tagList(file: ts.SourceFile, node: ts.Expression): string[] | null {
  let list: ts.Expression = node;
  if (ts.isIdentifier(node)) {
    const declaration = file.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find((d) => ts.isIdentifier(d.name) && d.name.text === node.text);
    if (declaration?.initializer == null) return null;
    list = declaration.initializer;
  }
  while (ts.isAsExpression(list)) list = list.expression;
  if (!ts.isArrayLiteralExpression(list) || !list.elements.every(ts.isStringLiteralLike))
    return null;
  return list.elements.map((element) => (element as ts.StringLiteralLike).text);
}

/** Why each `test(...)` call in a repro breaks the tag rules. */
function tagProblems(source: string): string[] {
  const file = ts.createSourceFile("repro.e2e.ts", source, ts.ScriptTarget.Latest, true);
  // File-level constants and functions that send a [mock:...] prompt (RATE_LIMIT_PROMPT, and a
  // startRetryCountdown that sends it), found to a fixed point.
  const mockNames = new Set<string>();
  const sendsMockPrompt = (node: ts.Node): boolean =>
    (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)
      ? node.getText(file).includes("[mock:")
      : ts.isIdentifier(node) && mockNames.has(node.text)) ||
    (ts.forEachChild(node, (child) => sendsMockPrompt(child) || undefined) ?? false);
  const declarations = file.statements.flatMap((statement): [string, ts.Node][] => {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body)
      return [[statement.name.text, statement.body]];
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap((d): [string, ts.Node][] =>
      ts.isIdentifier(d.name) && d.initializer ? [[d.name.text, d.initializer]] : []
    );
  });
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, node] of declarations)
      if (!mockNames.has(name) && sendsMockPrompt(node)) {
        mockNames.add(name);
        grew = true;
      }
  }
  const problems: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "test"
    ) {
      const [title, options, body] = node.arguments;
      const name = title != null && ts.isStringLiteralLike(title) ? title.text : "<untitled>";
      const property =
        options != null && ts.isObjectLiteralExpression(options)
          ? options.properties
              .filter(ts.isPropertyAssignment)
              .filter((p) => ts.isIdentifier(p.name) && p.name.text === "tags")
              .at(-1)
          : undefined;
      const tags = property == null ? null : tagList(file, property.initializer);
      if (tags == null) problems.push(`${name}: tags are not a literal list`);
      else {
        if (!tags.includes("bugbash")) problems.push(`${name}: no bugbash tag`);
        if (tags.every((tag) => LANE_TAGS.has(tag))) problems.push(`${name}: no bug ID tag`);
        // The free run sends every repro without mock-only to the real app AI when a key works.
        if (body != null && sendsMockPrompt(body) && !tags.includes("mock-only"))
          problems.push(`${name}: sends a [mock:...] prompt without the mock-only tag`);
        if (tags.includes("known-failure") && !tags.some((tag) => /^\d+$/.test(tag)))
          problems.push(`${name}: known-failure without the open issue's number`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

test("the tag rules catch each kind of mistake", () => {
  const ok =
    'test("a", { tags: ["bugbash", "6116", "mock-only"] }, async () => { send("[mock:x]"); });';
  expect(tagProblems(ok)).toEqual([]);
  expect(
    tagProblems('const T = ["bugbash", "n1"] as const;\ntest("b", { tags: T }, async () => {});')
  ).toEqual([]);
  expect(tagProblems('test("c", { tags: ["6116"] }, async () => {});')).toEqual([
    "c: no bugbash tag",
  ]);
  expect(tagProblems('test("d", { tags: ["bugbash", "mock-only"] }, async () => {});')).toEqual([
    "d: no bug ID tag",
  ]);
  expect(
    tagProblems('test("e", { tags: ["bugbash", "B1"] }, async () => { send("[mock:x]"); });')
  ).toEqual(["e: sends a [mock:...] prompt without the mock-only tag"]);
  const viaConstant =
    'const P = `[mock:error:api] x`;\ntest("h", { tags: ["bugbash", "B1"] }, async () => { send(P); });';
  expect(tagProblems(viaConstant)).toEqual([
    "h: sends a [mock:...] prompt without the mock-only tag",
  ]);
  expect(
    tagProblems('test("f", { tags: ["bugbash", "known-failure", "x"] }, async () => {});')
  ).toEqual(["f: known-failure without the open issue's number"]);
  expect(tagProblems('test("g", { tags: TAGS }, async () => {});')).toEqual([
    "g: tags are not a literal list",
  ]);
});

test("every repro carries the tags its runs select on", () => {
  const files = fs
    .readdirSync(REPROS, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".e2e.ts"));
  expect(files.length).toBeGreaterThan(0);
  const problems = files.flatMap((name) =>
    tagProblems(fs.readFileSync(path.join(REPROS, name), "utf8")).map((p) => `${name}: ${p}`)
  );
  expect(problems).toEqual([]);
});
