/**
 * How the history index catches one session up with its transcript files, decided from file
 * stats alone. HistoryService keeps two files per session (historyService.ts):
 * - chat-archive.jsonl is append-only sealed history. Growth on the same inode is new rows after
 *   the indexed offset; any other change (a shrink, a new inode from an atomic rewrite, changed
 *   bytes before the offset) means a truncate or recovery rewrote it, so the session is rebuilt.
 * - chat.jsonl is the active epoch and is rewritten at every stream end, so any change re-reads
 *   it whole.
 */

export interface FileStat {
  ino: number;
  size: number;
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
}

/** The session's files now. A missing file is absent. */
export interface SessionObservation {
  archive?: FileStat;
  /** Digest of the current archive's bytes at the watermark's anchor range (see needsArchiveAnchor). */
  archiveAnchor?: string | null;
  chat?: FileStat;
}

export type CatchUpPlan =
  | { kind: "noop" }
  | { kind: "remove" }
  | { kind: "rebuild" }
  | { kind: "incremental"; archiveFromByte: number | null; reparseChat: boolean };

export const ARCHIVE_ANCHOR_BYTES = 64;

function sameStat(a: FileStat | null | undefined, b: FileStat | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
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
  return planIncremental(archive, !sameStat(prev.chat, now.chat));
}

function planIncremental(
  archive: Exclude<ArchiveStep, { kind: "rebuild" }>,
  reparseChat: boolean
): CatchUpPlan {
  if (archive.kind === "unchanged" && !reparseChat) return { kind: "noop" };
  return {
    kind: "incremental",
    archiveFromByte: archive.kind === "append" ? archive.from : null,
    reparseChat,
  };
}
