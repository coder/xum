// Vitest config for the oracle files (tests/oracles/*.oracle.ts) only: bun test and Jest keep the rest of
// the suite. Run the oracles through the gap check (`make test-oracles`), not through Vitest alone.
import { defineConfig } from "vitest/config";

const repo = new URL(".", import.meta.url).pathname;
// scripts/oracles/affected.mjs (make test-oracles-affected) names the oracle files a change needs
// here, comma-separated, so a gap check runs and judges with those oracles alone.
const only = (process.env.XUM_ORACLE_FILES ?? "").split(",").filter(Boolean);

export default defineConfig({
  resolve: { alias: [{ find: /^@\//, replacement: `${repo}src/` }] },
  test: { include: only.length > 0 ? only : ["tests/oracles/**/*.oracle.ts"] },
});
