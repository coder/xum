import { describe, expect, test } from "bun:test";
import {
  decideCatchUp,
  needsArchiveAnchor,
  needsChatDigest,
  type CatchUpPlan,
  type FileStat,
  type SessionObservation,
  type SessionWatermark,
} from "./catchUp";

const stat = (ino: number, size: number, mtimeMs = 1): FileStat => ({ ino, size, mtimeMs });
const archive = stat(7, 1_000);
const chat = stat(8, 300);
const indexed: SessionWatermark = {
  archive,
  archiveBytes: 900,
  archiveAnchor: "A",
  chat,
  chatBytes: 250,
  chatDigest: "D",
};
const noArchive = { archive: null, archiveBytes: 0, archiveAnchor: "" };

const cases: Array<[string, SessionWatermark | undefined, SessionObservation, CatchUpPlan]> = [
  ["never indexed, no files", undefined, {}, { kind: "noop" }],
  ["never indexed", undefined, { chat }, { kind: "rebuild" }],
  ["both files gone", indexed, {}, { kind: "remove" }],
  ["nothing changed", indexed, { archive, chat }, { kind: "noop" }],
  [
    "chat rewritten before the indexed bytes",
    indexed,
    { archive, chat: stat(9, 310), chatDigest: "E" },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 0 },
  ],
  [
    "stream end replaced chat (new inode), indexed bytes intact",
    indexed,
    { archive, chat: stat(9, 320), chatDigest: "D" },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 250 },
  ],
  [
    "chat appended on the same inode",
    indexed,
    { archive, chat: stat(8, 400, 2), chatDigest: "D" },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 250 },
  ],
  [
    "chat shrank below the indexed bytes",
    indexed,
    { archive, chat: stat(9, 200) },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 0 },
  ],
  [
    "archive appended while chat kept its prefix: chat is read whole",
    indexed,
    { archive: stat(7, 2_000, 2), archiveAnchor: "A", chat: stat(9, 320), chatDigest: "D" },
    { kind: "incremental", archiveFromByte: 900, chatFromByte: 0 },
  ],
  [
    "chat changed after an index that held none of its rows",
    { ...indexed, chatBytes: 0, chatDigest: "" },
    { archive, chat: stat(9, 320) },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 0 },
  ],
  [
    "chat deleted",
    indexed,
    { archive },
    { kind: "incremental", archiveFromByte: null, chatFromByte: 0 },
  ],
  [
    "archive appended on the same inode",
    indexed,
    { archive: stat(7, 2_000, 2), archiveAnchor: "A", chat: stat(9, 10) },
    { kind: "incremental", archiveFromByte: 900, chatFromByte: 0 },
  ],
  [
    "torn tail completed, chat unchanged",
    indexed,
    { archive: stat(7, 1_000, 2), archiveAnchor: "A", chat },
    { kind: "incremental", archiveFromByte: 900, chatFromByte: null },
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
    // Bun's statSync reports whole milliseconds and Node's keeps the fraction, so an index one
    // runtime wrote must not look stale to the other.
    "the same files seen with and without the sub-millisecond mtime",
    { ...indexed, archive: stat(7, 1_000, 1_700_000_000_123.456), chat: stat(8, 300, 42.9) },
    { archive: stat(7, 1_000, 1_700_000_000_123), chat: stat(8, 300, 42) },
    { kind: "noop" },
  ],
  [
    "first rotation creates the archive",
    { ...noArchive, chat, chatBytes: 0, chatDigest: "" },
    { archive: stat(12, 400), chat: stat(13, 50) },
    { kind: "incremental", archiveFromByte: 0, chatFromByte: 0 },
  ],
  [
    "archive that held only a torn row was replaced",
    { ...indexed, archive: stat(12, 40), archiveBytes: 0, archiveAnchor: "" },
    { archive: stat(14, 400), chat },
    { kind: "incremental", archiveFromByte: 0, chatFromByte: null },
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

describe("needsChatDigest", () => {
  test("asks for the digest only to judge a resume after indexed bytes, archive unchanged", () => {
    expect(needsChatDigest(indexed, { archive, chat: stat(9, 320) })).toBe(true);
    expect(needsChatDigest(indexed, { archive, chat })).toBe(false);
    expect(needsChatDigest(indexed, { archive, chat: stat(9, 200) })).toBe(false);
    expect(needsChatDigest(indexed, { archive: stat(7, 2_000, 2), chat: stat(9, 320) })).toBe(
      false
    );
    expect(needsChatDigest(undefined, { chat })).toBe(false);
  });
});
