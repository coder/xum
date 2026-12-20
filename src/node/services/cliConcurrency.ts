// Count model turns, not workspace rows, ancestors, observers, or queued messages. Only a
// foreground command waiting on a receipt can lend its running turn's slot. Returning a lent
// slot never interrupts work already admitted: the next start waits for spare capacity.
export class CliConcurrency {
  private readonly running = new Map<AbortSignal, string>();
  private readonly queue = new Map<AbortSignal, { workspaceId: string; start: () => void }>();
  private readonly waits = new Map<string, number>();

  constructor(private readonly limit: () => number) {}

  isQueued(workspaceId: string): boolean {
    return Array.from(this.queue.values()).some((turn) => turn.workspaceId === workspaceId);
  }

  isForegroundAwaiting(workspaceId: string): boolean {
    return this.waits.has(workspaceId);
  }

  startForegroundAwait(workspaceId: string): () => void {
    this.waits.set(workspaceId, (this.waits.get(workspaceId) ?? 0) + 1);
    this.drain();
    return () => {
      const remaining = (this.waits.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) this.waits.set(workspaceId, remaining);
      else this.waits.delete(workspaceId);
    };
  }

  // AgentSession serializes preparations within a workspace. Wait only once a queued message
  // reaches the head of that workspace's queue, using its turn's lifetime, not the connection's.
  async acquire(workspaceId: string, signal: AbortSignal): Promise<(() => void) | undefined> {
    if (signal.aborted) return;
    const ready = Promise.withResolvers<void>();
    const cancel = () => {
      if (this.queue.delete(signal)) ready.resolve();
    };
    signal.addEventListener("abort", cancel, { once: true });
    this.queue.set(signal, { workspaceId, start: ready.resolve });
    try {
      this.drain();
      await ready.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (!this.running.has(signal)) return;
    return () => {
      this.running.delete(signal);
      this.drain();
    };
  }

  private drain() {
    if (this.queue.size === 0) return;
    let available = this.limit();
    for (const id of this.running.values()) if (!this.isForegroundAwaiting(id)) available--;
    for (const [signal, { workspaceId, start }] of this.queue) {
      if (available <= 0) break;
      this.queue.delete(signal);
      this.running.set(signal, workspaceId);
      available--;
      start();
    }
  }
}
