#!/usr/bin/env bun
/**
 * Startup import guard (replaces check_eager_imports.sh / check_bundle_size.sh, #233).
 *
 * Heavy packages (the AI SDK, provider SDKs, DuckDB, ...) must stay off the eager
 * startup path: the Electron main process has to show the splash screen before it
 * loads services, and the CLI shim routes subcommands before loading any of them.
 *
 * The main process is compiled per file by tsc (CommonJS, no bundling), so the size
 * of dist/desktop/main.js says nothing about what it loads. Instead this walks the
 * real static import graph: esbuild resolves every entry point (tsconfig path aliases
 * included, type-only imports elided like tsc does) and records each import's kind.
 * Third-party packages are traversed too, so an allowed package that loads a banned
 * one is caught. Banned packages, Node built-ins and `electron` stay external.
 *
 * Eager edges:
 * - Project code: only static `import`/`export ... from`. `await import()` is the
 *   documented lazy-loading mechanism, and `require()` is lint-banned
 *   (`no-require-imports`), so each call is a reviewed escape hatch; the CLI shim
 *   uses it to route subcommands lazily.
 * - Packages (node_modules): static imports and `require()` calls, since CommonJS
 *   packages load their dependencies with top-level `require()`. A `require()` inside
 *   a function is counted too, which errs on the side of reporting.
 *
 * Known limitations (static analysis cannot see them):
 * - A module-scope `import()` (e.g. `const p = import("ai")`) starts loading at startup
 *   but is treated as lazy, because the metafile does not say where the call sits.
 *   Keep dynamic imports inside the functions that need them.
 * - Computed loaders, such as a `createRequire()` result or `require(variable)`, are
 *   invisible to the import graph.
 * `make check-startup-imports-runtime` (scripts/check-startup-imports-runtime.ts) covers
 * both for the desktop main process after a build.
 *
 * Run: bun scripts/check-startup-imports.ts
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import * as esbuild from "esbuild";

export interface StartupEntry {
  /** Entry module, relative to the project root. */
  entry: string;
  /** Why this module's eager graph is startup-critical. */
  reason: string;
  /**
   * How the build emits this entry, which decides the package export branch Node loads:
   * "commonjs" (tsc output, `require` branch) or "bundle" (bundled, `import` branch).
   */
  output: EntryOutput;
  /** Build output the runtime actually loads, relative to the project root. */
  dist: string;
}

export type EntryOutput = "commonjs" | "bundle";

// The registration test in check-startup-imports.test.ts fails when package.json
// `main`/`bin` or a BrowserWindow `preload:` script points at a build output that is not
// some entry's `dist`. It cannot cheaply detect worker threads (e.g.
// src/node/utils/main/workerPool.ts, the analytics worker) or CLI subcommand modules:
// whether those start before the splash screen is runtime control flow, and worker
// threads have their own module registry, so neither this static guard nor the runtime
// check sees them. Register new ones here by hand.
export const STARTUP_ENTRIES: readonly StartupEntry[] = [
  {
    entry: "src/cli/index.ts",
    reason: "CLI shim; runs before every subcommand and the desktop app",
    output: "commonjs",
    dist: "dist/cli/index.js",
  },
  {
    entry: "src/cli/tool.ts",
    reason: "`xum tool`; every tool call that bash makes through the bridge starts it",
    output: "commonjs",
    dist: "dist/cli/tool.js",
  },
  {
    entry: "src/desktop/main.ts",
    reason: "Electron main process before the splash screen (loadServices() loads the rest)",
    output: "commonjs",
    dist: "dist/desktop/main.js",
  },
  {
    entry: "src/desktop/preload.ts",
    reason: "renderer preload script",
    // Makefile builds dist/preload.js with `bun build`, not tsc.
    output: "bundle",
    dist: "dist/preload.js",
  },
];

/**
 * Package names, or `@scope/*` for a whole scope. These are only needed once services
 * run, and each costs noticeable load time.
 */
export const BANNED_PACKAGES: readonly string[] = [
  "ai",
  "@ai-sdk/*",
  "@aws-sdk/*",
  "@duckdb/*",
  "@modelcontextprotocol/*",
  // Provider SDKs outside @ai-sdk/*, lazily loaded by src/common/constants/providers.ts.
  "@openrouter/ai-sdk-provider",
  "ollama-ai-provider-v2",
  "typescript",
  // Load only once services run (~170 ms together plus the zod-built schema modules);
  // desktop main imports them lazily in loadServices() so they stay after the splash (#4423).
  "effect",
  "zod",
  // The macOS agent sandbox (srt and its zod 3); only agent commands need it.
  "@anthropic-ai/sandbox-runtime",
];

export interface EagerImportViolation {
  entry: string;
  /** Banned package name (not the full specifier). */
  packageName: string;
  /** Shortest eager import chain: entry, intermediate modules, then the import specifier. */
  chain: string[];
}

export interface EagerGraphSize {
  /** Project modules (outside node_modules) loaded eagerly. */
  projectModules: number;
  /** Distinct third-party packages loaded eagerly (built-ins and externals excluded). */
  packages: number;
}

export interface StartupImportReport {
  violations: EagerImportViolation[];
  /** Eager graph size per entry (informational). */
  eagerGraphSizes: Record<string, EagerGraphSize>;
}

// tsconfig path aliases resolve to project files, not packages.
const PATH_ALIAS_PREFIXES = ["@/", "@shared/"];

const BUILTIN_MODULES = new Set(builtinModules);

/** Packages provided by the runtime rather than loaded from node_modules. */
const RUNTIME_PROVIDED_PACKAGES = new Set(["electron"]);

/** Marks the nested build.resolve() call so the plugin does not recurse into itself. */
const CJS_RESOLVE = Symbol("cjs-resolve");

/** Owning package of a resolved node_modules path ("node_modules/@a/b/x.js" -> "@a/b"). */
export function packageNameOfFile(file: string): string {
  return packageNameOf(file.split("node_modules/").pop()!);
}

function isInNodeModules(file: string): boolean {
  return file.startsWith("node_modules/") || file.includes("/node_modules/");
}

function isBareSpecifier(specifier: string): boolean {
  return (
    !specifier.startsWith(".") &&
    !path.isAbsolute(specifier) &&
    !PATH_ALIAS_PREFIXES.some((prefix) => specifier.startsWith(prefix))
  );
}

/** "@scope/pkg/sub" -> "@scope/pkg", "pkg/sub" -> "pkg". */
export function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export function isBannedPackage(packageName: string, banned: readonly string[]): boolean {
  return banned.some((pattern) =>
    pattern.endsWith("/*") ? packageName.startsWith(pattern.slice(0, -1)) : packageName === pattern
  );
}

export async function analyzeStartupImports(options: {
  rootDir: string;
  entries: readonly string[];
  banned: readonly string[];
  /** Build output of every entry in this call; see StartupEntry.output. */
  output: EntryOutput;
}): Promise<StartupImportReport> {
  assert(path.isAbsolute(options.rootDir), "rootDir must be absolute");
  assert(options.entries.length > 0, "at least one entry is required");

  // esbuild reports importer paths through the real filesystem, so a symlinked root
  // (macOS temp dirs: mkdtemp returns /var/folders/..., esbuild resolves importers to
  // /private/var/folders/...) would make path.relative produce ../..-littered project
  // paths that never match the metafile keys. Compare against the real root instead.
  const rootDir = realpathSync(options.rootDir);

  // esbuild lists imports it elided (type-only or unused bindings) in the metafile as
  // unresolved externals without calling onResolve. Record the banned imports that were
  // really resolved so elided ones are not mistaken for eager loads. The kind is part of
  // the key: a lazy `import("ai")` must not vouch for an elided static import of "ai".
  const resolvedBannedImports = new Set<string>();
  const edgeKey = (importer: string, kind: string, specifier: string) =>
    `${importer}\0${kind}\0${specifier}`;
  const toProjectPath = (file: string) => path.relative(rootDir, file).split(path.sep).join("/");

  const result = await esbuild.build({
    absWorkingDir: options.rootDir,
    entryPoints: [...options.entries],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "cjs",
    outdir: path.join(options.rootDir, ".startup-imports-unused-outdir"),
    logLevel: "silent",
    // Native addons and wasm blobs are leaves; their contents do not matter here.
    loader: { ".node": "empty", ".wasm": "empty" },
    plugins: [
      {
        name: "externalize-banned-and-builtin",
        setup(build) {
          build.onResolve({ filter: /.*/ }, async (args) => {
            if (!isBareSpecifier(args.path) || args.pluginData === CJS_RESOLVE) return undefined;
            const packageName = packageNameOf(args.path);
            if (args.path.startsWith("node:") || BUILTIN_MODULES.has(packageName)) {
              return { path: args.path, external: true };
            }
            if (RUNTIME_PROVIDED_PACKAGES.has(packageName)) {
              return { path: args.path, external: true };
            }
            const importer = toProjectPath(args.importer);
            if (isBannedPackage(packageName, options.banned)) {
              resolvedBannedImports.add(edgeKey(importer, args.kind, args.path));
              return { path: args.path, external: true };
            }
            // Allowed package: resolve it so its own imports are walked. When tsc emits
            // project code as CommonJS, Node loads the package's "require" export branch
            // even for a source `import`; esbuild would pick the "import" branch.
            if (
              options.output === "commonjs" &&
              args.kind === "import-statement" &&
              !isInNodeModules(importer)
            ) {
              const resolved = await build.resolve(args.path, {
                kind: "require-call",
                importer: args.importer,
                resolveDir: args.resolveDir,
                pluginData: CJS_RESOLVE,
              });
              if (resolved.errors.length === 0) return { path: resolved.path };
            }
            return undefined;
          });
        },
      },
    ],
  });

  const inputs = result.metafile.inputs;
  const report: StartupImportReport = { violations: [], eagerGraphSizes: {} };

  for (const entry of options.entries) {
    assert(inputs[entry] != null, `esbuild did not resolve entry ${entry}`);
    // Breadth-first search so each reported chain is a shortest path.
    const parent = new Map<string, string>();
    const visited = new Set<string>([entry]);
    const queue = [entry];
    const reported = new Set<string>();
    while (queue.length > 0) {
      const file = queue.shift()!;
      const input = inputs[file];
      assert(input != null, `metafile is missing ${file}`);
      const fromPackage = isInNodeModules(file);
      for (const imp of input.imports) {
        const eager =
          imp.kind === "import-statement" || (fromPackage && imp.kind === "require-call");
        if (!eager) continue;
        const specifier = imp.original ?? imp.path;
        let bannedPackage: string | undefined;
        if (imp.external) {
          if (!resolvedBannedImports.has(edgeKey(file, imp.kind, specifier))) continue;
          bannedPackage = packageNameOf(specifier);
        } else if (
          isInNodeModules(imp.path) &&
          isBannedPackage(packageNameOfFile(imp.path), options.banned)
        ) {
          // Reached through an alias (e.g. a package.json "imports" entry) rather than
          // the banned package's own name.
          bannedPackage = packageNameOfFile(imp.path);
        }
        if (bannedPackage != null) {
          if (reported.has(bannedPackage)) continue;
          reported.add(bannedPackage);
          const chain = [imp.external ? specifier : imp.path];
          for (let at: string | undefined = file; at != null; at = parent.get(at)) chain.push(at);
          report.violations.push({ entry, packageName: bannedPackage, chain: chain.reverse() });
        } else if (!visited.has(imp.path)) {
          visited.add(imp.path);
          parent.set(imp.path, file);
          queue.push(imp.path);
        }
      }
    }
    const packageFiles = [...visited].filter(isInNodeModules);
    report.eagerGraphSizes[entry] = {
      projectModules: visited.size - packageFiles.length,
      packages: new Set(packageFiles.map(packageNameOfFile)).size,
    };
  }
  return report;
}

async function main(): Promise<number> {
  const rootDir = path.resolve(import.meta.dir, "..");
  const report: StartupImportReport = { violations: [], eagerGraphSizes: {} };
  for (const output of ["commonjs", "bundle"] as const) {
    const entries = STARTUP_ENTRIES.filter((e) => e.output === output).map((e) => e.entry);
    if (entries.length === 0) continue;
    const part = await analyzeStartupImports({ rootDir, entries, banned: BANNED_PACKAGES, output });
    report.violations.push(...part.violations);
    Object.assign(report.eagerGraphSizes, part.eagerGraphSizes);
  }

  for (const { entry, reason } of STARTUP_ENTRIES) {
    const size = report.eagerGraphSizes[entry];
    console.log(
      `${entry}: ${size.projectModules} eager project modules, ${size.packages} packages (${reason})`
    );
  }
  if (report.violations.length === 0) {
    console.log("✅ No banned packages on the eager startup path");
    return 0;
  }
  for (const violation of report.violations) {
    console.error(`\n❌ ${violation.entry} eagerly loads "${violation.packageName}":`);
    console.error(violation.chain.map((step, i) => `   ${i === 0 ? "" : "→ "}${step}`).join("\n"));
  }
  console.error(
    "\nLoad the module with `await import()` from the code path that needs it" +
      " (see loadServices() in src/desktop/main.ts), or use `import type` for types."
  );
  return 1;
}

if (import.meta.main) {
  process.exit(await main());
}
