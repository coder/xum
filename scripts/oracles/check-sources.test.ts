// Cases for scripts/oracles/check-sources.mjs: an owns entry whose file the gap check never
// mutates fails make static-check.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadOwnsReader, oracleFiles, ownsOutsideSources } from "./check-sources.mjs";

let root: string;
let reader: Awaited<ReturnType<typeof loadOwnsReader>>;

beforeAll(async () => {
  reader = await loadOwnsReader();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "check-oracle-sources-")));
  fs.mkdirSync(path.join(root, "src"));
  for (const name of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(root, "src", name), "");
  fs.mkdirSync(path.join(root, "tests/oracles/nested"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "tests/oracles/one.oracle.ts"),
    [
      'oracleProperty({ id: "one", owns: ["src/a.ts#run", "src/b.ts#Class.method", "src/b.ts"] });',
      // A path that is no owns entry: a doc example, and a value an assertion compares.
      'const example = "src/c.ts#L2-4";',
      'expect(config).toEqual({ owns: ["src/c.ts"] });',
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(root, "tests/oracles/nested/two.oracle.ts"),
    'registerLaw("two", { owns: ["src/b.ts#other"] });'
  );
  fs.writeFileSync(path.join(root, "tests/oracles/helper.ts"), 'call({ owns: ["src/c.ts"] });');
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("names each owned file the list leaves out, once, with the entries that own it", () => {
  const files = oracleFiles(root);
  expect(files).toEqual(["tests/oracles/nested/two.oracle.ts", "tests/oracles/one.oracle.ts"]);
  expect(ownsOutsideSources(reader, root, files, ["src/a.ts"])).toEqual({
    outside: [
      {
        source: "src/b.ts",
        entries: [
          "tests/oracles/nested/two.oracle.ts: src/b.ts#other",
          "tests/oracles/one.oracle.ts: src/b.ts#Class.method",
          "tests/oracles/one.oracle.ts: src/b.ts",
        ],
      },
    ],
    unreadable: [],
  });
});

test("passes when the list holds every owned file, in any spelling of its path", () => {
  expect(ownsOutsideSources(reader, root, oracleFiles(root), ["./src/a.ts", "src//b.ts"])).toEqual({
    outside: [],
    unreadable: [],
  });
});

test("reports an owns list the gap check cannot read", () => {
  const file = "tests/oracles/three.oracle.ts";
  fs.writeFileSync(path.join(root, file), "oracleProperty({ id: 'three', owns: OWNED });");
  try {
    expect(ownsOutsideSources(reader, root, [file], ["src/a.ts"]).unreadable).toEqual([
      `${file}: its owns list is not a literal list, so the gap report cannot read what it owns`,
    ]);
  } finally {
    fs.rmSync(path.join(root, file));
  }
});
