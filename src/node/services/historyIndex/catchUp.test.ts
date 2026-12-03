import { describe, expect, test } from "bun:test";
import {
  decideCatchUp,
  needsArchiveAnchor,
  type CatchUpPlan,
  type FileStat,
  type SessionObservation,
  type SessionWatermark,
} from "./catchUp";

const stat = (ino: number, size: number, mtimeMs = 1): FileStat => ({ ino, size, mtimeMs });
const archive = stat(7, 1_000);
const chat = stat(8, 300);
const indexed: SessionWatermark = { archive, archiveBytes: 900, archiveAnchor: "A", chat };

const cases: Array<[string, SessionWatermark | undefined, SessionObservation, CatchUpPlan]> = [
  ["never indexed, no files", undefined, {}, { kind: "noop" }],
  ["never indexed", undefined, { chat }, { kind: "rebuild" }],
  ["both files gone", indexed, {}, { kind: "remove" }],
  ["nothing changed", indexed, { archive, chat }, { kind: "noop" }],
  [
    "chat rewritten",
    indexed,
    { archive, chat: stat(9, 310) },
    { kind: "incremental", archiveFromByte: null, reparseChat: true },
  ],
  [
    "chat deleted",
    indexed,
    { archive },
    { kind: "incremental", archiveFromByte: null, reparseChat: true },
  ],
  [
    "archive appended on the same inode",
    indexed,
    { archive: stat(7, 2_000, 2), archiveAnchor: "A", chat: stat(9, 10) },
    { kind: "incremental", archiveFromByte: 900, reparseChat: true },
  ],
  [
    "torn tail completed, chat unchanged",
    indexed,
    { archive: stat(7, 1_000, 2), archiveAnchor: "A", chat },
    { kind: "incremental", archiveFromByte: 900, reparseChat: false },
  ],
  [
    "bytes before the offset changed",
    indexed,
    { archive: stat(7, 2_000, 2), archiveAnchor: "B", chat },
    { kind: "rebuild" },
  ],
  [
    "archive replaced (new inode)",
    indexed,
    { archive: stat(11, 2_000), chat },
    { kind: "rebuild" },
  ],
  [
    "archive shrank below the offset",
    indexed,
    { archive: stat(7, 500, 2), chat },
    { kind: "rebuild" },
  ],
  ["archive deleted", indexed, { chat }, { kind: "rebuild" }],
  [
    "first rotation creates the archive",
    { archive: null, archiveBytes: 0, archiveAnchor: "", chat },
    { archive: stat(12, 400), chat: stat(13, 50) },
    { kind: "incremental", archiveFromByte: 0, reparseChat: true },
  ],
  [
    "archive that held only a torn row was replaced",
    { archive: stat(12, 40), archiveBytes: 0, archiveAnchor: "", chat },
    { archive: stat(14, 400), chat },
    { kind: "incremental", archiveFromByte: 0, reparseChat: false },
  ],
];

describe("decideCatchUp", () => {
  for (const [name, prev, now, expected] of cases) {
    test(name, () => {
      expect(decideCatchUp(prev, now)).toEqual(expected);
    });
  }
});

describe("needsArchiveAnchor", () => {
  test("asks for the anchor only to judge an append after indexed bytes", () => {
    expect(needsArchiveAnchor(indexed, stat(7, 2_000, 2))).toBe(true);
    expect(needsArchiveAnchor(indexed, archive)).toBe(false);
    expect(needsArchiveAnchor(indexed, stat(11, 2_000))).toBe(false);
    expect(needsArchiveAnchor(undefined, archive)).toBe(false);
  });
});
