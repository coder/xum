import type { SessionFiles } from "./sessionFiles";

/** The SessionFiles writes that ownedWrites checks, and the only members its result exposes. */
export interface OwnedWrites {
  readonly promises: Pick<SessionFiles["promises"], "rename" | "rm" | "rmdir" | "unlink">;
  writeFileAtomic: SessionFiles["writeFileAtomic"];
  ensurePrivateDir: SessionFiles["ensurePrivateDir"];
}

/**
 * Path writes that first check that the caller still owns its lock. A holder that lost the history
 * write lock to a successor (a reclaimed stale lock) then stops before its next write instead of
 * changing the successor's files; fileLock.ts leaves that check to the holder ("Holders still
 * expose `assertStillOwned` for critical sections"). The check runs right before each write, so no
 * other file call fits between them. The result exposes only the writes it checks, so a write
 * that a caller adds through it cannot skip the check. Reads stay on SessionFiles, and so do the
 * sync members, whose callers check with no await before the write (see SessionFiles), and `open`,
 * whose handle's writes the caller checks itself.
 */
export function ownedWrites(
  files: SessionFiles,
  assertStillOwned: (() => Promise<void>) | undefined
): OwnedWrites {
  if (assertStillOwned === undefined) return files;
  const p = files.promises;
  return {
    promises: {
      rename: async (...args: Parameters<typeof p.rename>) => {
        await assertStillOwned();
        return p.rename(...args);
      },
      rm: async (...args: Parameters<typeof p.rm>) => {
        await assertStillOwned();
        return p.rm(...args);
      },
      rmdir: async (...args: Parameters<typeof p.rmdir>) => {
        await assertStillOwned();
        return p.rmdir(...args);
      },
      unlink: async (...args: Parameters<typeof p.unlink>) => {
        await assertStillOwned();
        return p.unlink(...args);
      },
    },
    writeFileAtomic: async (...args: Parameters<SessionFiles["writeFileAtomic"]>) => {
      await assertStillOwned();
      return files.writeFileAtomic(...args);
    },
    ensurePrivateDir: async (dirPath: string) => {
      await assertStillOwned();
      return files.ensurePrivateDir(dirPath);
    },
  };
}
