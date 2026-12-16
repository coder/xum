import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface Block {
  rules?: Record<string, unknown>;
  jsPlugins?: unknown[];
}
interface Config extends Block {
  overrides?: Block[];
}

// Local shape for the untyped CommonJS helper; only the members these tests exercise.
interface OxlintSplitModule {
  splitConfig(config: Config): { native: Config; js: Config };
  jsFiles(cwd: string, env: Record<string, string | undefined>): string;
  isOwnFileRule(rule: string): boolean;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain CommonJS script helper with no ESM entry
const oxlintSplit = require("../scripts/lib/oxlint_split.js") as OxlintSplitModule;

const repoConfig = (): Config =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".oxlintrc.json"), "utf8")) as Config;

describe("oxlint split", () => {
  it("puts every rule of the real config in exactly one pass, own-file JS rules in the JS pass", () => {
    const config = repoConfig();
    const { native, js } = oxlintSplit.splitConfig(config);
    const nativeRules = [native, ...(native.overrides ?? [])].flatMap((b) =>
      Object.keys(b.rules ?? {})
    );
    const jsRules = (js.overrides ?? []).flatMap((b) => Object.keys(b.rules ?? {}));
    const allRules = [config, ...(config.overrides ?? [])].flatMap((b) =>
      Object.keys(b.rules ?? {})
    );
    expect([...nativeRules, ...jsRules].sort()).toEqual([...allRules].sort());
    expect(jsRules.every((rule) => oxlintSplit.isOwnFileRule(rule))).toBe(true);
    expect(nativeRules.some((rule) => oxlintSplit.isOwnFileRule(rule))).toBe(false);
    expect(Object.keys(js.rules ?? {})).toEqual([]);
  });

  it("keeps the oracle rules that read other modules in the pass over every file", () => {
    expect(oxlintSplit.isOwnFileRule("oracle/pure-model")).toBe(false);
    expect(oxlintSplit.isOwnFileRule("oracle/probe-form")).toBe(true);
    expect(oxlintSplit.isOwnFileRule("local/no-direct-web-storage")).toBe(true);
  });

  it("runs the JS pass on every file when a CSS file changes, and on the changed files otherwise", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oxlint-split-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
      git("init", "-q");
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(dir, "src", "b.css"), ".b {}\n");
      git("add", ".");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
      const env = { XUM_LINT_BASE: "HEAD" };
      fs.appendFileSync(path.join(dir, "src", "a.ts"), "export const c = 2;\n");
      expect(oxlintSplit.jsFiles(dir, env).split("\n").slice(1)).toEqual(["src/a.ts", ""]);
      fs.appendFileSync(path.join(dir, "src", "b.css"), ".c {}\n");
      expect(oxlintSplit.jsFiles(dir, env)).toBe("full src/b.css changed\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
