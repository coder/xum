import { describe, expect, test } from "bun:test";
import { ESLint, Linter } from "eslint";
import tseslint from "typescript-eslint";
import config from "../eslint.config.mjs";

// Rules that replaced AGENTS.md prose (no emoji icons, audited HTML sinks, backend logging).
// Lint snippets with only the rule under test enabled; the file-scope tests read the real config.
const localPlugin = (config as { plugins?: Record<string, unknown> }[]).find(
  (entry) => entry.plugins?.local !== undefined
)?.plugins?.local;

function lint(code: string, rule: string, filename = "src/browser/example.tsx"): string[] {
  const linter = new Linter({ configType: "flat" });
  const messages = linter.verify(
    code,
    [
      {
        files: ["**/*.ts", "**/*.tsx"],
        languageOptions: {
          parser: tseslint.parser as Linter.Parser,
          parserOptions: { ecmaFeatures: { jsx: true } },
        },
        plugins: { local: localPlugin as never },
        rules: { [rule]: "error" },
      },
    ],
    filename
  );
  return messages.map((message) => message.ruleId ?? message.message);
}

async function enabledFor(file: string, rule: string): Promise<boolean> {
  const eslint = new ESLint();
  const resolved = (await eslint.calculateConfigForFile(file)) as {
    rules?: Record<string, unknown>;
  };
  const value = resolved.rules?.[rule];
  const severity: unknown = Array.isArray(value) ? (value as unknown[])[0] : value;
  return severity === 2 || severity === "error";
}

describe("local/no-emoji-in-jsx", () => {
  test.each([
    "const a = <span>🚀 Launch</span>;",
    'const a = <Badge label="✅" />;',
    'const a = <span>{"⚠️"}</span>;',
    "const a = <span>{`done ✅`}</span>;",
  ])("reports %s", (code) => {
    expect(lint(code, "local/no-emoji-in-jsx")).toEqual(["local/no-emoji-in-jsx"]);
  });

  test.each([
    // Text symbols render as ordinary glyphs, not emoji.
    "const a = <span>★</span>;",
    "const a = <span>✕</span>;",
    // Data and comments are not rendered text.
    'const map = { "🚀": Rocket };',
    "const a = <span>{/* 🚀 */}ok</span>;",
  ])("allows %s", (code) => {
    expect(lint(code, "local/no-emoji-in-jsx")).toEqual([]);
  });

  test("applies to renderer components but not to EmojiIcon or stories", async () => {
    expect(await enabledFor("src/browser/components/Foo.tsx", "local/no-emoji-in-jsx")).toBe(true);
    expect(
      await enabledFor(
        "src/browser/components/icons/EmojiIcon/EmojiIcon.tsx",
        "local/no-emoji-in-jsx"
      )
    ).toBe(false);
    expect(
      await enabledFor("src/browser/components/Foo.stories.tsx", "local/no-emoji-in-jsx")
    ).toBe(false);
  });
});

describe("local/require-html-sink-audit", () => {
  const rule = "local/require-html-sink-audit";
  test.each([
    "const a = <div dangerouslySetInnerHTML={{ __html: html }} />;",
    "const a = <div {...{ dangerouslySetInnerHTML: { __html: html } }} />;",
    "el.innerHTML = html;",
    "el.outerHTML = `<b>${name}</b>`;",
    'el.insertAdjacentHTML("beforeend", html);',
  ])("reports %s", (code) => {
    expect(lint(code, rule)).toEqual([rule]);
  });

  test.each([
    "// SECURITY AUDIT: Shiki escapes all content\nconst a = <div dangerouslySetInnerHTML={{ __html: html }} />;",
    "/* SECURITY AUDIT: DOMPurify */\nel.innerHTML = clean;",
    // A constant has no input to sanitize.
    'el.innerHTML = "<p>Missing workspace</p>";',
    "el.innerHTML = `<p>static</p>`;",
    'el.insertAdjacentHTML("beforeend", "<hr>");',
  ])("allows %s", (code) => {
    expect(lint(code, rule)).toEqual([]);
  });

  test("an audit comment far above the sink does not count", () => {
    const code = `// SECURITY AUDIT: stale\n${"\n".repeat(20)}el.innerHTML = html;`;
    expect(lint(code, rule)).toEqual([rule]);
  });
});

describe("no-console in backend code", () => {
  test("is an error in src/node services and off for ACP, the log sink and tests", async () => {
    expect(await enabledFor("src/node/services/foo.ts", "no-console")).toBe(true);
    expect(await enabledFor("src/node/acp/agent.ts", "no-console")).toBe(false);
    expect(await enabledFor("src/node/services/log.ts", "no-console")).toBe(false);
    expect(await enabledFor("src/node/services/foo.test.ts", "no-console")).toBe(false);
  });
});

describe("local/no-history-service-double", () => {
  const rule = "local/no-history-service-double";
  test.each([
    "const h = {} as HistoryService;",
    "const h = { appendToHistory } as unknown as HistoryService;",
    "const h = {} as Partial<HistoryService>;",
    "const h = { getHistory } satisfies Partial<HistoryService>;",
  ])("reports %s", (code) => {
    expect(lint(code, rule, "src/node/example.test.ts")).toEqual([rule]);
  });

  test("allows other casts", () => {
    expect(lint("const c = {} as unknown as Config;", rule, "src/node/example.test.ts")).toEqual(
      []
    );
  });
});
