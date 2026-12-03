/**
 * How the history index catches one session up with its transcript files, decided from file
 * stats alone. HistoryService keeps two files per session (historyService.ts):
 * - chat-archive.jsonl is append-only sealed history. Growth on the same inode is new rows after
 *   the indexed offset; any other change (a shrink, a new inode from an atomic rewrite, changed
 *   bytes before the offset) means a truncate or recovery rewrote it, so the session is rebuilt.
 * - chat.jsonl is the active epoch. Typing appends to it, and every stream end replaces it by temp
 *   file + rename (updateHistory) with the rows before the changed one copied byte for byte. So a
 *   new inode does not mean new content: when the bytes before the indexed offset still hash to
 *   the stored digest, only the rows after it are read. Any other change re-reads it whole.
 */

export interface FileStat {
  ino: number;
  size: number;
  /** Compared and stored in whole milliseconds: Bun's statSync drops the fraction Node keeps. */
  mtimeMs: number;
}

/** What the index last read of one session. */
export interface SessionWatermark {
  archive: FileStat | null;
  /** Archive bytes indexed so far; always just after a newline (a torn tail is read later). */
  archiveBytes: number;
  /**
   * Digest of the ARCHIVE_ANCHOR_BYTES that end at archiveBytes. A freed inode number can come
   * back with an atomic rewrite, so a matching inode alone does not prove the prefix is intact.
   */
  archiveAnchor: string;
  chat: FileStat | null;
  /**
   * chat.jsonl bytes the index holds: through the last row that yielded index entries. Rows after
   * it yield none (the empty placeholder a stream end replaces, a reset row), so they are read
   * again next time and a stream end that replaces the placeholder leaves this prefix intact.
   */
  chatBytes: number;
  /** sha256 of chat.jsonl's [0, chatBytes): the proof that the prefix is intact on any inode. */
  chatDigest: string;
}

/** The session's files now. A missing file is absent. */
export interface SessionObservation {
  archive?: FileStat;
  /** Digest of the current archive's bytes at the watermark's anchor range (see needsArchiveAnchor). */
  archiveAnchor?: string | null;
  chat?: FileStat;
  /** Digest of the current chat.jsonl's [0, chatBytes) of the watermark (see needsChatDigest). */
  chatDigest?: string | null;
}

/**
 * Where to read each file from: null leaves its rows as they are; 0 drops them and reads it
 * whole; a later offset reads only the rows after it.
 */
export type CatchUpPlan =
  | { kind: "noop" }
  | { kind: "remove" }
  | { kind: "rebuild" }
  | { kind: "incremental"; archiveFromByte: number | null; chatFromByte: number | null };

export const ARCHIVE_ANCHOR_BYTES = 64;

function sameStat(a: FileStat | null | undefined, b: FileStat | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  // Whole milliseconds, so an index written under one runtime is current under the other.
  return a.ino === b.ino && a.size === b.size && Math.floor(a.mtimeMs) === Math.floor(b.mtimeMs);
}

/** Whether decideCatchUp needs the current archive's anchor digest to judge an append. */
export function needsArchiveAnchor(prev: SessionWatermark | undefined, archive: FileStat): boolean {
  return (
    prev?.archive != null &&
    prev.archiveBytes > 0 &&
    prev.archive.ino === archive.ino &&
    archive.size >= prev.archiveBytes &&
    !sameStat(prev.archive, archive)
  );
}

/**
 * Whether decideCatchUp needs the current chat.jsonl's prefix digest to judge a resume: its
 * indexed bytes are still there, and the archive, whose rows come first, did not change.
 */
export function needsChatDigest(
  prev: SessionWatermark | undefined,
  now: { archive?: FileStat; chat: FileStat }
): boolean {
  return (
    prev?.chat != null &&
    prev.chatBytes > 0 &&
    now.chat.size >= prev.chatBytes &&
    !sameStat(prev.chat, now.chat) &&
    sameStat(prev.archive, now.archive)
  );
}

type ArchiveStep = { kind: "unchanged" } | { kind: "rebuild" } | { kind: "append"; from: number };

function decideArchive(prev: SessionWatermark, now: SessionObservation): ArchiveStep {
  if (sameStat(prev.archive, now.archive)) return { kind: "unchanged" };
  if (now.archive == null) return { kind: "rebuild" };
  if (prev.archive == null)
    return prev.archiveBytes === 0 ? { kind: "append", from: 0 } : { kind: "rebuild" };
  if (!needsArchiveAnchor(prev, now.archive)) {
    // Only an archive indexed to byte 0 may change inode or shrink without a rebuild.
    return prev.archiveBytes === 0 ? { kind: "append", from: 0 } : { kind: "rebuild" };
  }
  return now.archiveAnchor === prev.archiveAnchor
    ? { kind: "append", from: prev.archiveBytes }
    : { kind: "rebuild" };
}

export function decideCatchUp(
  prev: SessionWatermark | undefined,
  now: SessionObservation
): CatchUpPlan {
  if (now.archive == null && now.chat == null) return prev ? { kind: "remove" } : { kind: "noop" };
  if (prev == null) return { kind: "rebuild" };
  const archive = decideArchive(prev, now);
  if (archive.kind === "rebuild") return archive;
  return planIncremental(archive, decideChat(prev, now));
}

function planIncremental(
  archive: Exclude<ArchiveStep, { kind: "rebuild" }>,
  chatFromByte: number | null
): CatchUpPlan {
  if (archive.kind === "unchanged" && chatFromByte == null) return { kind: "noop" };
  return {
    kind: "incremental",
    archiveFromByte: archive.kind === "append" ? archive.from : null,
    chatFromByte,
  };
}

function decideChat(prev: SessionWatermark, now: SessionObservation): number | null {
  if (sameStat(prev.chat, now.chat)) return null;
  const resumes =
    now.chat != null &&
    needsChatDigest(prev, { archive: now.archive, chat: now.chat }) &&
    now.chatDigest === prev.chatDigest;
  return resumes ? prev.chatBytes : 0;
}
