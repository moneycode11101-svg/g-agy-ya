import type {
  ProviderSlotSnapshot,
  SlotPriority,
} from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId } from '../../../src/shared/agentProtocol';

const PRIORITY_RANK: Readonly<Record<SlotPriority, number>> = {
  person: 0,
  work: 1,
  recovery: 2,
};

const DEFAULT_PROVIDER_LIMITS: Readonly<Record<string, number>> = {
  'agent-agy': 3,
  'agent-claude': 2,
  'agent-codex': 3,
  'agent-pi': 3,
};

const FALLBACK_DEFAULT_LIMIT = 2;

function normalizeLimit(max: number): number {
  if (max === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(max)) return 1;
  return Math.max(1, Math.trunc(max));
}

function makeAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error('Slot acquisition aborted');
  err.name = 'AbortError';
  return err;
}

interface Waiter {
  readonly priorityRank: number;
  readonly seq: number;
  settled: boolean;
  admit: () => void;
}

export interface SlotLease {
  readonly adapterId: AgentAdapterId;
  readonly priority: SlotPriority;
  readonly acquiredAtMs: number;
  /** Idempotent release — safe to invoke multiple times. */
  release(): void;
}

/**
 * In-place resizable counting semaphore with priority ordering (`person > work > recovery`,
 * FIFO within the same priority) and leak-free `AbortSignal` queue removal.
 * Combines `omp/parallel.ts` (#3464, #3749) and `mixdog/admission/lane.rs`.
 */
export class ResizableSemaphore {
  private currentLimit: number;
  private currentActive = 0;
  private nextSeq = 0;
  private readonly queue: Waiter[] = [];

  constructor(max: number) {
    this.currentLimit = normalizeLimit(max);
  }

  get activeCount(): number {
    return this.currentActive;
  }

  get limit(): number {
    return this.currentLimit;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /**
   * Acquires a slot with priority `person(0) > work(1) > recovery(2)` (FIFO per priority).
   * If `signal` aborts while queued, the waiter is immediately spliced out so future
   * `release()` calls never wake an abandoned waiter or leak concurrency slots.
   */
  acquire(priority: SlotPriority = 'work', signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal));
    }

    if (this.currentActive < this.currentLimit) {
      this.currentActive += 1;
      return Promise.resolve(this.createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const rank = PRIORITY_RANK[priority] ?? PRIORITY_RANK.work;
      const waiter: Waiter = {
        priorityRank: rank,
        seq: this.nextSeq++,
        settled: false,
        admit: () => {
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
          resolve(this.createRelease());
        },
      };

      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
        }
        reject(makeAbortError(signal!));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.enqueueSorted(waiter);
    });
  }

  /**
   * Adjusts concurrency ceiling in-place without replacing the semaphore instance (#3464):
   * - Raising immediately admits queued waiters in priority order.
   * - Lowering lets active holders drain naturally before admitting new waiters.
   */
  resize(newMax: number): void {
    this.currentLimit = normalizeLimit(newMax);
    this.drain();
  }

  private enqueueSorted(waiter: Waiter): void {
    let insertAt = this.queue.length;
    for (let i = 0; i < this.queue.length; i += 1) {
      const cur = this.queue[i]!;
      if (
        waiter.priorityRank < cur.priorityRank ||
        (waiter.priorityRank === cur.priorityRank && waiter.seq < cur.seq)
      ) {
        insertAt = i;
        break;
      }
    }
    this.queue.splice(insertAt, 0, waiter);
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.currentActive > 0) {
        this.currentActive -= 1;
      }
      this.drain();
    };
  }

  private drain(): void {
    while (this.currentActive < this.currentLimit && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      next.settled = true;
      this.currentActive += 1;
      next.admit();
    }
  }
}

/**
 * Per-provider turn-scoped concurrency broker (`omp/provider-concurrency.ts`).
 * Holds one `ResizableSemaphore` per adapter so runtime limit updates resize in-place
 * and parent tool-wait pauses never deadlock child turns (#3749).
 */
export class ProviderSlotBroker {
  private readonly semaphores = new Map<string, ResizableSemaphore>();

  constructor(initialLimits?: Partial<Record<string, number>>) {
    const merged: Record<string, number> = { ...DEFAULT_PROVIDER_LIMITS };
    if (initialLimits) {
      for (const [adapterId, lim] of Object.entries(initialLimits)) {
        if (typeof lim === 'number') {
          merged[adapterId] = lim;
        }
      }
    }
    for (const [adapterId, lim] of Object.entries(merged)) {
      this.semaphores.set(adapterId, new ResizableSemaphore(lim));
    }
  }

  setLimit(adapterId: AgentAdapterId, max: number): void {
    const existing = this.semaphores.get(adapterId);
    if (existing) {
      existing.resize(max);
      return;
    }
    this.semaphores.set(adapterId, new ResizableSemaphore(max));
  }

  async acquire(
    adapterId: AgentAdapterId,
    priority: SlotPriority = 'work',
    signal?: AbortSignal
  ): Promise<SlotLease> {
    const sem = this.getOrCreate(adapterId);
    const release = await sem.acquire(priority, signal);
    return {
      adapterId,
      priority,
      acquiredAtMs: Date.now(),
      release,
    };
  }

  getSnapshots(adapterIds?: readonly AgentAdapterId[]): ProviderSlotSnapshot[] {
    const ids =
      adapterIds && adapterIds.length > 0
        ? adapterIds
        : Array.from(this.semaphores.keys());

    return ids.map((adapterId) => {
      const sem = this.semaphores.get(adapterId);
      if (sem) {
        return {
          adapterId,
          active: sem.activeCount,
          limit: sem.limit,
          queued: sem.queuedCount,
        };
      }
      return {
        adapterId,
        active: 0,
        limit: DEFAULT_PROVIDER_LIMITS[adapterId] ?? FALLBACK_DEFAULT_LIMIT,
        queued: 0,
      };
    });
  }

  private getOrCreate(adapterId: AgentAdapterId): ResizableSemaphore {
    let sem = this.semaphores.get(adapterId);
    if (!sem) {
      sem = new ResizableSemaphore(
        DEFAULT_PROVIDER_LIMITS[adapterId] ?? FALLBACK_DEFAULT_LIMIT
      );
      this.semaphores.set(adapterId, sem);
    }
    return sem;
  }
}
