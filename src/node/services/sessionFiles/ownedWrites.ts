import type { SessionFiles } from "./sessionFiles";

/**
 * SessionFiles whose path writes first check that the caller still owns its lock. A holder that
 * lost the history write lock to a successor (a reclaimed stale lock) then stops before its next
 * write instead of changing the successor's files; fileLock.ts leaves that check to the holder
 * ("Holders still expose `assertStillOwned` for critical sections"). The check runs right before
 * each write, so no other file call fits between them. Reads pass through, and so do the sync
 * members, whose callers check with no await before the write (see SessionFiles), and `open`,
 * whose handle's writes the caller checks itself.
 */
export function ownedWrites(
  files: SessionFiles,
  assertStillOwned: (() => Promise<void>) | undefined
): SessionFiles {
  if (assertStillOwned === undefined) return files;
  const p = files.promises;
  return {
    ...files,
    promises: {
      ...p,
      appendFile: async (...args: Parameters<typeof p.appendFile>) => {
        await assertStillOwned();
        return p.appendFile(...args);
      },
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
      writeFile: async (...args: Parameters<typeof p.writeFile>) => {
        await assertStillOwned();
        return p.writeFile(...args);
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
