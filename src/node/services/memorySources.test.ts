import { describe, expect, it } from "bun:test";
import { MEMORY_SOURCES_MAX_PER_FILE } from "@/common/constants/memory";
import { extractMemoryDescription } from "./memoryService";
import {
  mergeMemorySources,
  parseMemorySource,
  readMemorySources,
  resolveSourceInput,
  withMemorySources,
  type MemorySource,
} from "./memorySources";

const src = (workspaceId: string, itemId: string): MemorySource => ({ workspaceId, itemId });
const refs = (sources: readonly MemorySource[]): string[] =>
  sources.map((source) => `${source.workspaceId}:${source.itemId}`);

describe("parseMemorySource", () => {
  const cases: Array<[string, MemorySource | null]> = [
    ["a9109145ea:12", src("a9109145ea", "12")],
    [" ws-1:007 ", src("ws-1", "7")],
    ["legacy.proj_branch-x:0", src("legacy.proj_branch-x", "0")],
    ["a9109145ea", null],
    ["a9109145ea:", null],
    [":12", null],
    ["-ws:12", null],
    ["ws one:12", null],
    ["ws:12:3", null],
    ["ws:m:abc", null],
    ["r:1:chat:0:deadbeef", null],
    ["ws:1234567890123456", null],
    [`${"w".repeat(129)}:1`, null],
  ];
  for (const [raw, expected] of cases) {
    it(`parses ${JSON.stringify(raw.slice(0, 40))}`, () => {
      expect(parseMemorySource(raw)).toEqual(expected);
    });
  }
});

describe("readMemorySources", () => {
  const cases: Array<[string, string, string[]]> = [
    ["no frontmatter", "plain fact\n", []],
    ["no sources key", "---\ndescription: d\n---\nfact\n", []],
    ["flow list", "---\ndescription: d\nsources: [a1:3, b2:40]\n---\nfact\n", ["a1:3", "b2:40"]],
    ["block list", "---\nsources:\n  - a1:3\n  - b2:40\n---\n", ["a1:3", "b2:40"]],
    ["duplicates collapse", "---\nsources: [a1:3, b2:4, a1:03]\n---\n", ["b2:4", "a1:3"]],
    ["malformed entries skipped", "---\nsources: [a1:3, nope, 7, a1:x]\n---\n", ["a1:3"]],
    ["invalid YAML", "---\nsources: [a1:3\ndescription: : :\n---\n", []],
    ["scalar value", "---\nsources: a1:3\n---\n", []],
  ];
  for (const [name, content, expected] of cases) {
    it(name, () => {
      expect(refs(readMemorySources(content))).toEqual(expected);
    });
  }
});

describe("mergeMemorySources", () => {
  it("moves a source cited again to the newest position", () => {
    const merged = mergeMemorySources([src("a", "1"), src("b", "2")], [src("a", "1")]);
    expect(refs(merged)).toEqual(["b:2", "a:1"]);
  });

  it("keeps only the newest sources past the cap", () => {
    const existing = Array.from({ length: MEMORY_SOURCES_MAX_PER_FILE }, (_, i) =>
      src("a", String(i))
    );
    const merged = mergeMemorySources(existing, [src("b", "100"), src("b", "101")]);
    expect(merged).toHaveLength(MEMORY_SOURCES_MAX_PER_FILE);
    expect(refs(merged).slice(0, 2)).toEqual(["a:2", "a:3"]);
    expect(refs(merged).slice(-2)).toEqual(["b:100", "b:101"]);
  });
});

describe("withMemorySources", () => {
  const added = [src("ws1", "12")];
  const cases: Array<[string, string, string]> = [
    ["adds frontmatter to a bare file", "fact\n", "---\nsources: [ws1:12]\n---\nfact\n"],
    [
      "ends existing frontmatter with the line",
      "---\ndescription: Lock facts\n---\nfact\n",
      "---\ndescription: Lock facts\nsources: [ws1:12]\n---\nfact\n",
    ],
    [
      "merges into the line where it stands",
      "---\nsources: [ws0:1]\ndescription: d\n---\nfact\n",
      "---\nsources: [ws0:1, ws1:12]\ndescription: d\n---\nfact\n",
    ],
    [
      "replaces a hand-written block list",
      "---\nsources:\n- ws0:1\n- ws0:2\ndescription: d\n---\nfact\n",
      "---\nsources: [ws0:1, ws0:2, ws1:12]\ndescription: d\n---\nfact\n",
    ],
    [
      "keeps CRLF line ends",
      "---\r\ndescription: d\r\n---\r\nfact\r\n",
      "---\r\ndescription: d\r\nsources: [ws1:12]\r\n---\r\nfact\r\n",
    ],
  ];
  for (const [name, content, expected] of cases) {
    it(name, () => {
      expect(withMemorySources(content, added)).toBe(expected);
    });
  }

  it("leaves the file as it is when nothing is added", () => {
    const content = "---\nsources: [b, ws0:1]\n---\nfact\n";
    expect(withMemorySources(content, [])).toBe(content);
  });

  // A build that knows nothing of sources reads the description with plain YAML.
  it("keeps the description readable to a build that ignores sources", () => {
    const content = withMemorySources("---\ndescription: Lock facts\n---\nfact\n", added);
    expect(extractMemoryDescription(content)).toBe("Lock facts");
    expect(refs(readMemorySources(content))).toEqual(["ws1:12"]);
  });
});

describe("resolveSourceInput", () => {
  const caller = (readable: ReadonlySet<string> | null) => {
    let lookups = 0;
    return {
      lookups: () => lookups,
      caller: {
        workspaceId: "me",
        readableWorkspaceIds: () => {
          lookups++;
          return readable;
        },
      },
    };
  };

  it("resolves self: to the caller without a scope lookup", () => {
    const probe = caller(null);
    const result = resolveSourceInput(["self:12", "me:3"], probe.caller);
    expect(result).toEqual({ ok: true, sources: [src("me", "12"), src("me", "3")] });
    expect(probe.lookups()).toBe(0);
  });

  it("accepts a workspace of the caller's project", () => {
    const result = resolveSourceInput(["peer:4"], caller(new Set(["me", "peer"])).caller);
    expect(result).toEqual({ ok: true, sources: [src("peer", "4")] });
  });

  const rejected: Array<[string, string[], ReadonlySet<string> | null]> = [
    ["a workspace outside the project", ["self:1", "other:4"], new Set(["me", "peer"])],
    ["any other workspace without project history", ["peer:4"], null],
    ["a malformed entry", ["self:abc"], new Set(["me"])],
    ["a self-scope row id", ["r:1:chat:0:abc"], new Set(["me"])],
    [
      "more entries than a file keeps",
      Array.from({ length: MEMORY_SOURCES_MAX_PER_FILE + 1 }, (_, i) => `self:${i}`),
      null,
    ],
  ];
  for (const [name, raw, readable] of rejected) {
    it(`rejects ${name}`, () => {
      expect(resolveSourceInput(raw, caller(readable).caller).ok).toBe(false);
    });
  }

  it("rejects self: when the caller has no workspace", () => {
    const result = resolveSourceInput(["self:1"], {
      workspaceId: undefined,
      readableWorkspaceIds: () => new Set(["me"]),
    });
    expect(result.ok).toBe(false);
  });
});
