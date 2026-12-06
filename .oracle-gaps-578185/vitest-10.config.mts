import { realpathSync } from 'node:fs'
import { mergeConfig } from 'vitest/config'
// The path rule beside this wrapper, by which copies are keyed.
import { posix } from './paths.mjs'
import * as config from "../vitest.oracle.config.mts"
// The package's config, read from its namespace at run time: a config with
// no default export then fails as it fails under Vitest, when it loads, and
// not when Vite bundles this wrapper, which esbuild reports on stderr
// itself (a static `config.default` is a warning there).
const base = Reflect.get(config, 'default')
// Vitest accepts a config object, a promise of one, or a function that
// returns one, as Vite reads it: a function is called and awaited, anything
// else is awaited, and what is not an object is refused.
export default async (env) => {
  const loaded = typeof base === 'function' ? await base(env) : await base
  if (loaded === null || typeof loaded !== 'object')
    throw new Error("vitest.oracle.config.mts: config must export or return an object.")
  const merged = mergeConfig(loaded, {
  plugins: [{
    name: 'oracle-gaps-schemata',
    enforce: 'pre',
    // A workspace dependency loads from its one-file bundle
    // (workspaceBundles). A copy of a test file is not resolved here, so
    // Vite keeps the absolute path that Vitest imports it by, and `load`
    // serves it.
    resolveId(source, importer) {
      const bundle = globalThis.__oracleGapsBundles?.get(source)
      if (bundle !== undefined) return bundle
      // A copy exists only in memory, so Vite would resolve its bare imports
      // from the config root (its basedir falls back to the root when the
      // importer is not on disk). It resolves them from the test file the copy
      // stands for, as that file's own run does (issue #312).
      const origin = importer && globalThis.__oracleGapsOrigins?.get(posix(importer))
      return origin === undefined ? undefined : this.resolve(source, origin, { skipSelf: true })
    },
    // Each module this context transforms, so a run is stored under the
    // text its context served, not under an edit that lands later in the
    // run (review of #55, F1). The runner hashes it as it hashes every
    // input (servedHash), not as another pre plugin has rewritten it (F-A).
    transform(code, id) {
      globalThis.__oracleGapsTransformed?.(10, id.split('?')[0])
    },
    load(id) {
      // Vite's own asset and worker queries ('?raw', '?url', '?worker&url', ...)
      // are loaded as written, so their module is not instrumented (a stated
      // limit: a worker's code is not mutated). Any other query is the module
      // itself, served instrumented under its plain id.
      const at = id.indexOf('?')
      if (at >= 0 && [...new URLSearchParams(id.slice(at + 1)).keys()].every((key) => ['raw', 'url', 'worker', 'sharedworker', 'inline'].includes(key))) return undefined
      const path = at < 0 ? id : id.slice(0, at)
      // A copy of a test file (runBatch) exists only in memory, so this
      // plugin, which loads before the config's own, answers for it.
      const copy = globalThis.__oracleGapsCopies?.get(posix(path))
      if (copy !== undefined) return copy
      // This context's authored patch, or else the instrumented source of the
      // current check, both set by the runner in this process.
      try {
        const real = realpathSync(path)
        return globalThis.__oracleGapsServe?.[10]?.get(real) ?? globalThis.__oracleGapsSchemata?.get(real)
      } catch { return undefined }
    },
  }],
  })
  // The harness runs before the package's own setup files, so that it sees
  // the worker's globals before a setup file adds to them.
  merged.test = { ...merged.test, setupFiles: ["/home/coder/.xum/src/xum/agent_poteto-agent_862eab64e5/.oracle-gaps-578185/capture-setup.mjs", ...[merged.test?.setupFiles ?? []].flat()] }
  return merged
}
