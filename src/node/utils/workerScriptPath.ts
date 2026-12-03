import * as path from "node:path";

/**
 * Path of a worker script that ships beside its caller: `<baseName>.ts` when Bun runs the source
 * (tests), else `<baseName>.js` in the caller's compiled `dist/` folder. ts-jest transpiles .ts
 * files but runs them on Node, which cannot load a .ts worker, so only Bun takes the .ts path.
 * A bundled runtime (dist/runtime/server-bundle.js) resolves its workers in dist/runtime.
 */
export function resolveWorkerScriptPath(callerFile: string, baseName: string): string {
  const callerDir = path.dirname(callerFile);
  if (process.versions.bun != null && path.extname(callerFile) === ".ts") {
    return path.join(callerDir, `${baseName}.ts`);
  }
  const parts = callerDir.split(path.sep);
  const srcIndex = parts.lastIndexOf("src");
  // Running compiled code from a source checkout: the worker lives in the dist/ twin.
  if (srcIndex !== -1 && !parts.includes("dist")) parts[srcIndex] = "dist";
  return path.join(parts.join(path.sep), `${baseName}.js`);
}
