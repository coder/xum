import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";

// The iOS app has no node_modules, so it bundles Pele itself. After a Pele upgrade, copy the file:
// cp node_modules/pele/dist/pele.global.js ios/Xum/Resources/pele.global.js
test("the iOS app bundles the Pele version that the web app renders with", () => {
  const read = (...file: string[]) => readFileSync(path.join(process.cwd(), ...file), "utf8");
  const bundled = read("ios", "Xum", "Resources", "pele.global.js");
  // Not toBe: a failure would print both 700 KB files.
  expect(bundled === read("node_modules", "pele", "dist", "pele.global.js")).toBe(true);
});
