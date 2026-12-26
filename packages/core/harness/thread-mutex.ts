/**
 * Per-thread FIFO async write mutex (REQ-057).
 * Serializes message writes, rolling summary updates, and post-turn memory
 * extraction per `threadId` so concurrent workspace slots (`Ctrl+1..5`) and
 * background routines never interleave or bleed context.
 */
export class ThreadWriteMutex {
  private readonly chains = new Map<string, Promise<void>>();

  public async withLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.chains.set(threadId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(threadId) === tail) {
        this.chains.delete(threadId);
      }
    }
  }

  public isLocked(threadId: string): boolean {
    return this.chains.has(threadId);
  }
}
