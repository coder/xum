/**
 * MutexMap - Generic mutex utility for serializing operations per key
 *
 * Prevents race conditions when multiple concurrent operations need to
 * modify the same resource (file, data structure, etc.) identified by a key.
 *
 * Example usage:
 * ```typescript
 * const fileLocks = new MutexMap<string>();
 *
 * // Serialize writes to the same file
 * await fileLocks.withLock("file.txt", async () => {
 *   await fs.writeFile("file.txt", data);
 * });
 * ```
 *
 * Not reentrant: a `withLock` nested inside another `withLock` on the same key
 * queues behind the outer call, so awaiting it from the outer operation
 * deadlocks both. Restructure so the inner work runs without re-locking.
 */
export class MutexMap<K> {
  private locks = new Map<K, Promise<void>>();

  /**
   * Execute an operation with exclusive access per key
   * Operations for the same key are serialized (run one at a time)
   * Operations for different keys can run concurrently
   */
  async withLock<T>(key: K, operation: () => Promise<T>): Promise<T> {
    // Chain onto the existing lock. A free key has none, and awaiting nothing still yields once,
    // so the operation never runs inside the withLock call that starts it.
    const previousLock = this.locks.get(key);

    let releaseLock: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    // ATOMIC: set our lock BEFORE awaiting previous
    // This prevents the TOCTOU race where multiple callers see the same
    // existing lock, all await it, then all proceed concurrently
    this.locks.set(key, lockPromise);

    try {
      await previousLock; // Wait for previous operation
      return await operation();
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- legacy site from before the ban; remove when touching this line
      releaseLock!();
      if (this.locks.get(key) === lockPromise) {
        this.locks.delete(key);
      }
    }
  }
}
