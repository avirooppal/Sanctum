export type InferencePriority = 'p0' | 'p1';

export interface PriorityQueueOptions {
  readonly maxConcurrent?: number;
  /** Minimum idle delay (ms) after the last P0 completion before starting a P1 job. */
  readonly p1IdleDelayMs?: number;
}

interface QueueEntry {
  readonly runId: string;
  readonly priority: InferencePriority;
  readonly signal: AbortSignal;
  readonly grant: (preemptSignal?: AbortSignal) => void;
  readonly abort: () => void;
}

interface ActiveP1Job {
  readonly runId: string;
  readonly controller: AbortController;
}

/**
 * Two-lane priority inference queue (REQ-056):
 * - P0 (interactive chat, approvals, slash commands) always runs before P1.
 * - Enqueuing P0 while a P1 job is active immediately aborts the P1 job's
 *   preempt AbortController so CPU-only 16 GB RAM machines never stall interactive turns.
 * - P1 (rolling summaries, entity extraction, embeddings) waits for `p1IdleDelayMs`
 *   after the last P0 completion.
 */
export class PriorityInferenceQueue {
  private readonly maxConcurrent: number;
  private readonly p1IdleDelayMs: number;
  private activeCount = 0;
  private readonly p0Queue: QueueEntry[] = [];
  private readonly p1Queue: QueueEntry[] = [];
  private readonly activeP1Jobs = new Map<string, ActiveP1Job>();
  private lastP0FinishedAt = 0;
  private p1Timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PriorityQueueOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
    this.p1IdleDelayMs = Math.max(0, options.p1IdleDelayMs ?? 3_000);
  }

  public get activeInferences(): number {
    return this.activeCount;
  }

  public get pendingP0Count(): number {
    return this.p0Queue.length;
  }

  public get pendingP1Count(): number {
    return this.p1Queue.length;
  }

  public async acquire(
    runId: string,
    signal: AbortSignal,
    priority: InferencePriority = 'p0',
  ): Promise<{ acquired: boolean; preemptSignal?: AbortSignal }> {
    if (signal.aborted) {
      return { acquired: false };
    }

    if (priority === 'p0') {
      // Immediately preempt any active P1 background jobs so P0 gets the CPU
      this.preemptActiveP1Jobs();
      if (this.p1Timer) {
        clearTimeout(this.p1Timer);
        this.p1Timer = null;
      }
      if (this.activeCount < this.maxConcurrent) {
        this.activeCount += 1;
        return { acquired: true };
      }
    } else {
      // P1 can start immediately only if no P0 active/queued AND idle delay elapsed
      const idleElapsed = Date.now() - this.lastP0FinishedAt;
      if (
        this.activeCount < this.maxConcurrent &&
        this.p0Queue.length === 0 &&
        (this.lastP0FinishedAt === 0 || idleElapsed >= this.p1IdleDelayMs)
      ) {
        const preemptCtrl = this.registerActiveP1(runId, signal);
        this.activeCount += 1;
        return { acquired: true, preemptSignal: preemptCtrl.signal };
      }
    }

    return new Promise<{ acquired: boolean; preemptSignal?: AbortSignal }>((resolve) => {
      const targetQueue = priority === 'p0' ? this.p0Queue : this.p1Queue;
      const entry: QueueEntry = {
        runId,
        priority,
        signal,
        grant: (preemptSignal?: AbortSignal) => {
          signal.removeEventListener('abort', onAbort);
          this.activeCount += 1;
          resolve({ acquired: true, preemptSignal });
        },
        abort: () => {
          signal.removeEventListener('abort', onAbort);
          resolve({ acquired: false });
        },
      };
      const onAbort = () => {
        const idx = targetQueue.indexOf(entry);
        if (idx !== -1) targetQueue.splice(idx, 1);
        resolve({ acquired: false });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      targetQueue.push(entry);

      if (priority === 'p1') {
        this.scheduleP1Drain();
      }
    });
  }

  public release(runId: string, priority: InferencePriority = 'p0'): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (priority === 'p0') {
      this.lastP0FinishedAt = Date.now();
    } else {
      this.activeP1Jobs.delete(runId);
    }
    this.drain();
  }

  public remove(runId: string): void {
    for (const q of [this.p0Queue, this.p1Queue]) {
      for (let i = q.length - 1; i >= 0; i--) {
        if (q[i]?.runId === runId) {
          const removed = q.splice(i, 1)[0];
          removed?.abort();
        }
      }
    }
    const activeP1 = this.activeP1Jobs.get(runId);
    if (activeP1) {
      activeP1.controller.abort('removed');
      this.activeP1Jobs.delete(runId);
    }
  }

  public dispose(): void {
    if (this.p1Timer) {
      clearTimeout(this.p1Timer);
      this.p1Timer = null;
    }
    this.preemptActiveP1Jobs();
    for (const q of [this.p0Queue, this.p1Queue]) {
      while (q.length > 0) {
        q.shift()?.abort();
      }
    }
  }

  private preemptActiveP1Jobs(): void {
    for (const [id, job] of this.activeP1Jobs.entries()) {
      if (!job.controller.signal.aborted) {
        job.controller.abort('preempted_by_p0');
      }
      this.activeP1Jobs.delete(id);
    }
  }

  private registerActiveP1(runId: string, externalSignal: AbortSignal): AbortController {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort('external_abort');
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    controller.signal.addEventListener(
      'abort',
      () => externalSignal.removeEventListener('abort', onExternalAbort),
      { once: true },
    );
    this.activeP1Jobs.set(runId, { runId, controller });
    return controller;
  }

  private drain(): void {
    // Always drain P0 first
    while (this.activeCount < this.maxConcurrent && this.p0Queue.length > 0) {
      const next = this.p0Queue.shift()!;
      if (next.signal.aborted) {
        next.abort();
        continue;
      }
      next.grant();
    }

    if (this.activeCount < this.maxConcurrent && this.p0Queue.length === 0 && this.p1Queue.length > 0) {
      this.scheduleP1Drain();
    }
  }

  private scheduleP1Drain(): void {
    if (this.p1Timer || this.p0Queue.length > 0 || this.p1Queue.length === 0) return;
    const elapsed = Date.now() - this.lastP0FinishedAt;
    const delay = this.lastP0FinishedAt === 0 ? 0 : Math.max(0, this.p1IdleDelayMs - elapsed);

    const runDrain = () => {
      this.p1Timer = null;
      while (
        this.activeCount < this.maxConcurrent &&
        this.p0Queue.length === 0 &&
        this.p1Queue.length > 0
      ) {
        const next = this.p1Queue.shift()!;
        if (next.signal.aborted) {
          next.abort();
          continue;
        }
        const preemptCtrl = this.registerActiveP1(next.runId, next.signal);
        next.grant(preemptCtrl.signal);
      }
    };

    if (delay <= 0) {
      runDrain();
    } else {
      this.p1Timer = setTimeout(runDrain, delay);
    }
  }
}
