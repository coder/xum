"use strict";

// Splits the oxlint run of `make lint` in two. Most of oxlint's time goes to the JS plugins
// (each file's AST is handed to JS), so the native rules check every file and the JS-plugin rules
// whose findings depend only on the linted file check only the files this branch changed.
//
// Why a rule of OWN_FILE_PLUGINS or OWN_FILE_RULES can skip an unchanged file: its finding is a
// function of that file's text, its path, the config, and the inputs listed in
// JS_PASS_FULL_TRIGGERS, all of which are unchanged since the merge base, which CI lints in full
// (make lint-full). Checked from source:
// - local/* (eslint-local-rules.mjs): imports only node:path and typescript; reads no other file
//   (no fs, no ts.sys); path rules work on the file's own path and import strings.
// - tailwindcss/* (eslint-plugin-tailwindcss): reads the CSS files of settings.tailwindcss.cssFiles
//   (lib/util/cssFiles.js), so any .css change runs the JS pass on every file.
// - storybook/*: only no-uninstalled-addons reads another file (package.json, a full trigger), and
//   it applies to .storybook/main.*, which oxlint does not lint here.
// - single rules of other JS plugins: see OWN_FILE_RULES. The rules of a JS plugin listed in
//   neither constant stay in the pass over every file.
//
// `--configs` writes the two configs next to .oxlintrc.json (its relative paths, ignorePatterns
// and override globs resolve from there) and fails unless every rule of every block lands in
// exactly one of them. Without it, the script prints `full <reason>` or `files <base>` and the
// files the JS pass checks.

const fs = require("node:fs");
const path = require("node:path");
const lintTargets = require("./lint_targets.js");

const OWN_FILE_PLUGINS = new Set(["local", "tailwindcss", "storybook"]);
// Single rules whose findings depend only on the linted file, from plugins whose other rules read
// more. The oracle rules are named only here: oracle/probe-form imports nothing and reads only its
// own AST, while the other oracle/* rules resolve and read imported modules
// (@tanstack/eslint-plugin-oracles src/modules.js), so they stay in the pass over every file.
const OWN_FILE_RULES = new Set(["oracle/probe-form"]);
const isOwnFileRule = (rule) =>
  OWN_FILE_PLUGINS.has(rule.split("/")[0]) || OWN_FILE_RULES.has(rule);

const JS_PASS_FULL_TRIGGERS = [
  /^\.oxlintrc\.json$/,
  /^scripts\/lib\/oxlint_split\.js$/,
  // tailwindcss rules read every CSS file outside node_modules, dot directories, dist and build.
  /\.css$/,
];

const NATIVE_CONFIG = ".oxlintrc.split-native.json";
const JS_CONFIG = ".oxlintrc.split-js.json";

function pluginName(entry) {
  if (typeof entry === "object") return entry.name;
  return entry.replace(/^(@[^/]+\/)?eslint-plugin-/, "");
}

function splitBlock(block) {
  const rules = block.rules ?? {};
  const keep = (want) =>
    Object.fromEntries(Object.entries(rules).filter(([r]) => isOwnFileRule(r) === want));
  const usedPlugins = (subset) => {
    const names = new Set(Object.keys(subset).map((r) => r.split("/")[0]));
    return (block.jsPlugins ?? []).filter((entry) => names.has(pluginName(entry)));
  };
  const make = (subset) => {
    const out = { ...block, rules: subset };
    if (block.jsPlugins) out.jsPlugins = usedPlugins(subset);
    if (out.jsPlugins && out.jsPlugins.length === 0) delete out.jsPlugins;
    return out;
  };
  return { native: make(keep(false)), js: make(keep(true)) };
}

function splitConfig(config) {
  const top = splitBlock(config);
  const overrides = (config.overrides ?? []).map(splitBlock);
  const native = { ...top.native, overrides: overrides.map((o) => o.native) };
  // The JS pass runs only the own-file JS rules: no native rule, at the top level or in a block.
  const js = {
    ...top.js,
    plugins: [],
    rules: {},
    overrides: overrides.map((o) => o.js).filter((o) => Object.keys(o.rules).length > 0),
  };
  const blocks = [config, ...(config.overrides ?? [])];
  blocks.forEach((block, i) => {
    const parts =
      i === 0 ? [native, { rules: {} }] : [native.overrides[i - 1], overrides[i - 1].js];
    for (const rule of Object.keys(block.rules ?? {})) {
      const hits = parts.filter((p) => Object.hasOwn(p.rules, rule)).length;
      if (hits !== 1 && !(i === 0 && isOwnFileRule(rule))) {
        throw new Error(`rule ${rule} of block ${i} is in ${hits} of the split configs`);
      }
    }
  });
  if (Object.keys(top.js.rules).length > 0) {
    throw new Error("an own-file JS rule at the top level of .oxlintrc.json is not supported");
  }
  return { native, js };
}

function writeConfigs(cwd) {
  const config = JSON.parse(fs.readFileSync(path.join(cwd, ".oxlintrc.json"), "utf8"));
  const { native, js } = splitConfig(config);
  fs.writeFileSync(path.join(cwd, NATIVE_CONFIG), JSON.stringify(native, null, 2) + "\n");
  fs.writeFileSync(path.join(cwd, JS_CONFIG), JSON.stringify(js, null, 2) + "\n");
}

function jsFiles(cwd = process.cwd(), env = process.env) {
  const base = lintTargets.resolveBase(cwd, env);
  if (base === null) return "full no merge base\n";
  const { changed, removed } = lintTargets.listChangedFiles(cwd, base);
  const trigger = [...changed, ...removed].find(
    (file) =>
      lintTargets.FULL_LINT_TRIGGERS.some((re) => re.test(file)) ||
      JS_PASS_FULL_TRIGGERS.some((re) => re.test(file))
  );
  if (trigger !== undefined) return `full ${trigger} changed\n`;
  const isLint = (file) => lintTargets.LINT_FILE_PATTERNS.some((re) => re.test(file));
  // Gitignored lint files (src/version.ts) are regenerated without a git change: always check them.
  const ignored = lintTargets.listIgnoredLintFiles(cwd);
  const files = [...new Set([...changed.filter(isLint), ...ignored])]
    .filter((file) => fs.existsSync(path.join(cwd, file)))
    .sort();
  return [`files ${base}`, ...files].join("\n") + "\n";
}

module.exports = { splitConfig, jsFiles, isOwnFileRule, NATIVE_CONFIG, JS_CONFIG };

if (require.main === module) {
  try {
    if (process.argv.includes("--configs")) writeConfigs(process.cwd());
    else process.stdout.write(jsFiles());
  } catch (error) {
    process.stderr.write(
      `oxlint_split: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  }
}
