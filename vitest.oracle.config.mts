// Vitest config for the oracle files (tests/oracles/*.oracle.ts) only: bun test and Jest keep the rest of
// the suite. Run the oracles through the gap check (`make test-oracles`), not through Vitest alone.
import { defineConfig } from "vitest/config";

const repo = new URL(".", import.meta.url).pathname;

export default defineConfig({
  resolve: { alias: [{ find: /^@\//, replacement: `${repo}src/` }] },
  test: { include: ["tests/oracles/**/*.oracle.ts"] },
});
