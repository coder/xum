import { createHash } from "node:crypto";
import * as path from "node:path";
import { CHAT_ARCHIVE_FILE_NAME, CHAT_FILE_NAME } from "@/common/constants/paths";
import type { SessionFiles } from "@/node/services/sessionFiles/sessionFiles";
import { isErrnoWithCode } from "@/node/utils/fs";
import type { HistoryAppendReceipts } from "./historyAppendProvenance";

/**
 * Truncate-transaction recovery, apart from the history service that writes the transactions.
 *
 * A rewrite of chat.jsonl and its archive (truncation, deletion, compaction) must land whole
 * across a crash. Its writer first publishes a marker holding the hashes of both files' final
 * contents and keeps the old archive as a tombstone, and removes both once the new files are
 * written. Recovery decides what an interrupted transaction left: files that match the marker
 * (finish it) or files that do not (put the tombstoned archive back). HistoryService decides what
 * to rewrite and holds the history locks; this module owns the marker format and the recovery
 * steps.
 */
export interface HistoryTruncateRecovery {
  /** The marker and tombstone of a workspace; a read-only scan fails closed while either exists. */
  artifactPaths(workspaceId: string): { marker: string; tombstone: string };
  /** Whether an interrupted transaction may be pending: one stat per artifact, no lock. */
  pending(workspaceId: string): Promise<boolean>;
  /** The marker text of a transaction whose final archive and chat.jsonl hold these bytes. */
  marker(finalArchive: Buffer | null, finalChat: Buffer | null): string;
  /**
   * Finish or roll back an interrupted transaction; true when it had committed. The caller holds
   * the history write lock, and `assertStillOwned` runs before each destructive step.
   */
  recover(workspaceId: string, assertStillOwned?: () => Promise<void>): Promise<boolean>;
  /**
   * recover() for a writer that holds the history write lock inside its receipts transaction:
   * a pending transaction first marks that receipt as more than appends.
   */
  recoverBeforeWrite(workspaceId: string, assertStillOwned?: () => Promise<void>): Promise<boolean>;
  /**
   * Recovery before a read that holds only the in-process history lock (r64). Recovery mutates the
   * archive, chat.jsonl and the marker, and an UNLOCKED recovery cannot tell a crashed transaction
   * from a LIVE rewrite in another backend (XUM_ALLOW_MULTIPLE_INSTANCES=1): rolling back a live
   * transaction can restore the old archive between the foreign writer's archive and chat writes,
   * so discarded history reappears with mismatched files. So: probe without the lock (no artifacts,
   * nothing to mutate, the read stays lock-free); with artifacts, recover under the write lock,
   * where recovery re-stats its inputs, so a foreign transaction that commits meanwhile leaves
   * nothing to do.
   */
  recoverBeforeRead(workspaceId: string): Promise<void>;
}

export interface FileHistoryTruncateRecoveryDeps {
  files: SessionFiles;
  sessionDir(workspaceId: string): string;
  /** The append receipts of a workspace, whose running mutation recovery marks as more than appends. */
  receipts(workspaceId: string): Pick<HistoryAppendReceipts, "invalidate">;
  /**
   * Run `recover` under the workspace's history write lock, inside a receipts transaction; skip
   * it for a workspace being removed (recovery must never resurrect files that removal deletes).
   */
  underWriteLock(
    workspaceId: string,
    recover: (assertStillOwned: () => Promise<void>) => Promise<void>
  ): Promise<void>;
}

interface TruncateHashes {
  finalArchiveHash: string | null;
  finalChatHash: string | null;
}

interface TruncateMarker extends TruncateHashes {
  rawHashes?: TruncateHashes & { version: 1 };
}

const contentsHash = (contents: string | Buffer): string =>
  createHash("sha256").update(contents).digest("hex");

const isHash = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));

function parseMarker(contents: string): TruncateMarker | null {
  try {
    const parsed: unknown = JSON.parse(contents);
    if (parsed === null || typeof parsed !== "object") {
      return null;
    }
    const marker = parsed as Record<string, unknown>;
    const finalArchiveHash = marker.finalArchiveHash;
    const finalChatHash = marker.finalChatHash;
    if (!isHash(finalArchiveHash) || !isHash(finalChatHash)) return null;
    const result: TruncateMarker = { finalArchiveHash, finalChatHash };
    if ("rawHashes" in marker) {
      const raw = marker.rawHashes;
      // An invalid extension is not a legacy marker: never downgrade its
      // verification to decoded hashes, which can hide changed invalid bytes.
      if (
        !raw ||
        typeof raw !== "object" ||
        !("version" in raw) ||
        raw.version !== 1 ||
        !("finalArchiveHash" in raw) ||
        !isHash(raw.finalArchiveHash) ||
        !("finalChatHash" in raw) ||
        !isHash(raw.finalChatHash)
      )
        return null;
      result.rawHashes = {
        version: 1,
        finalArchiveHash: raw.finalArchiveHash,
        finalChatHash: raw.finalChatHash,
      };
    }
    return result;
  } catch {
    return null;
  }
}

function contentsMatch(contents: Buffer | null, hash: string | null, rawHash?: string | null) {
  if (hash === null) return contents === null && (rawHash === undefined || rawHash === null);
  return (
    contents !== null &&
    contentsHash(contents.toString("utf8")) === hash &&
    (rawHash === undefined || contentsHash(contents) === rawHash)
  );
}

/** The marker and tombstone an interrupted transaction leaves next to a session's archive. */
export function truncateArtifactPaths(sessionDir: string): { marker: string; tombstone: string } {
  const archive = path.join(sessionDir, CHAT_ARCHIVE_FILE_NAME);
  return { marker: `${archive}.truncate.json`, tombstone: `${archive}.truncate` };
}

/** The file-backed recovery of the marker and tombstone next to a session's archive. */
export class FileHistoryTruncateRecovery implements HistoryTruncateRecovery {
  constructor(private readonly deps: FileHistoryTruncateRecoveryDeps) {}

  private paths(workspaceId: string) {
    const dir = this.deps.sessionDir(workspaceId);
    return {
      archive: path.join(dir, CHAT_ARCHIVE_FILE_NAME),
      chat: path.join(dir, CHAT_FILE_NAME),
      ...truncateArtifactPaths(dir),
    };
  }

  private async readExisting(filePath: string): Promise<Buffer | null> {
    try {
      return await this.deps.files.promises.readFile(filePath);
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) return null;
      throw error;
    }
  }

  private exists(filePath: string): Promise<boolean> {
    return this.deps.files.promises.stat(filePath).then(
      () => true,
      (error: unknown) => {
        if (isErrnoWithCode(error, "ENOENT")) return false;
        throw error;
      }
    );
  }

  artifactPaths(workspaceId: string): { marker: string; tombstone: string } {
    const { marker, tombstone } = this.paths(workspaceId);
    return { marker, tombstone };
  }

  async pending(workspaceId: string): Promise<boolean> {
    const { marker, tombstone } = this.paths(workspaceId);
    const [tombstoneExists, markerExists] = await Promise.all([
      this.exists(tombstone),
      this.exists(marker),
    ]);
    return tombstoneExists || markerExists;
  }

  marker(finalArchive: Buffer | null, finalChat: Buffer | null): string {
    return JSON.stringify({
      // Older builds hash decoded UTF-8. Keep these fields compatible so a
      // downgrade cannot roll back a committed byte-preserving truncation.
      finalArchiveHash: finalArchive === null ? null : contentsHash(finalArchive.toString("utf8")),
      finalChatHash: finalChat === null ? null : contentsHash(finalChat.toString("utf8")),
      rawHashes: {
        version: 1,
        finalArchiveHash: finalArchive === null ? null : contentsHash(finalArchive),
        finalChatHash: finalChat === null ? null : contentsHash(finalChat),
      },
    });
  }

  async recover(workspaceId: string, assertStillOwned?: () => Promise<void>): Promise<boolean> {
    const files = this.deps.files.promises;
    const paths = this.paths(workspaceId);
    const tombstoneExists = await this.exists(paths.tombstone);
    const markerBytes = await this.readExisting(paths.marker);
    if (markerBytes === null) {
      if (!tombstoneExists) {
        return false;
      }
      const archiveExists = (await this.readExisting(paths.archive)) !== null;
      if (assertStillOwned) await assertStillOwned();
      if (archiveExists) {
        await files.rm(paths.tombstone);
      } else {
        await files.rename(paths.tombstone, paths.archive);
      }
      return false;
    }

    const marker = parseMarker(markerBytes.toString("utf8"));
    const committed = async (parsed: TruncateMarker) =>
      contentsMatch(
        await this.readExisting(paths.archive),
        parsed.finalArchiveHash,
        parsed.rawHashes?.finalArchiveHash
      ) &&
      contentsMatch(
        await this.readExisting(paths.chat),
        parsed.finalChatHash,
        parsed.rawHashes?.finalChatHash
      );
    if (!tombstoneExists) {
      if (assertStillOwned) await assertStillOwned();
      await files.rm(paths.marker, { force: true });
      return marker !== null && (await committed(marker));
    }

    if (marker !== null && (await committed(marker))) {
      if (assertStillOwned) await assertStillOwned();
      await files.rm(paths.tombstone);
      if (assertStillOwned) await assertStillOwned();
      await files.rm(paths.marker, { force: true });
      return true;
    }

    if (assertStillOwned) await assertStillOwned();
    await files.rm(paths.archive, { force: true });
    if (assertStillOwned) await assertStillOwned();
    await files.rename(paths.tombstone, paths.archive);
    if (assertStillOwned) await assertStillOwned();
    await files.rm(paths.marker, { force: true });
    return false;
  }

  async recoverBeforeWrite(
    workspaceId: string,
    assertStillOwned?: () => Promise<void>
  ): Promise<boolean> {
    if (!(await this.pending(workspaceId))) return false;
    this.deps.receipts(workspaceId).invalidate();
    return this.recover(workspaceId, assertStillOwned);
  }

  async recoverBeforeRead(workspaceId: string): Promise<void> {
    if (!(await this.pending(workspaceId))) return;
    await this.deps.underWriteLock(workspaceId, async (assertStillOwned) => {
      await this.recoverBeforeWrite(workspaceId, assertStillOwned);
    });
  }
}
