import { armRecoveryTimer, type RecoveryClock } from './contextRecovery';

const SIX_HOURS = 6 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

export interface LimitAutoResumeOptions extends RecoveryClock {
  resume: (signal: AbortSignal) => void | Promise<void>;
  canRun?: () => boolean;
  onScheduled?: (at: number | null) => void;
  random?: () => number;
}

export interface LimitRejection {
  status: string;
  rateLimitType: string;
  resetMs: number;
  /** Optional absolute Unix milliseconds after interpreting the provider's Retry-After. */
  retryAtMs?: number;
}

/** Schedules the same session after a confirmed provider reset, never a quota workaround. */
export class LimitAutoResumeEngine {
  private deadline: number | null = null;
  private controller?: AbortController;
  private pendingReset?: number;
  private sinceInput = 0;
  private retryFloor = 0;
  private readonly attemptsByWindow = new Map<number, number>();
  private disposed = false;

  constructor(private readonly options: LimitAutoResumeOptions) {}

  get scheduledAt(): number | null { return this.deadline; }

  private setDeadline(at: number | null): void {
    if (this.deadline === at) return;
    this.deadline = at;
    this.options.onScheduled?.(at);
  }

  schedule({ status, rateLimitType, resetMs, retryAtMs }: LimitRejection): boolean {
    if (this.disposed) return false;
    const now = (this.options.now ?? Date.now)();
    for (const reset of this.attemptsByWindow.keys()) {
      if (now - reset >= SIX_HOURS) this.attemptsByWindow.delete(reset);
    }
    // Preserve an explicit provider floor across a refreshed reset time or a manual turn.
    if (retryAtMs !== undefined && Number.isSafeInteger(retryAtMs) && retryAtMs > this.retryFloor) {
      this.retryFloor = retryAtMs;
    }
    if (status !== 'rejected' || rateLimitType !== 'five_hour' ||
        !Number.isFinite(now) || !Number.isSafeInteger(resetMs) || resetMs <= 0 || Math.abs(resetMs - now) >= SIX_HOURS ||
        (retryAtMs !== undefined && (!Number.isSafeInteger(retryAtMs) || retryAtMs <= 0)) ||
        this.retryFloor - now >= SIX_HOURS ||
        this.sinceInput >= MAX_ATTEMPTS || (this.attemptsByWindow.get(resetMs) ?? 0) >= MAX_ATTEMPTS) {
      this.cancel();
      return false;
    }
    // Repeated events must neither postpone the same timer nor shorten a provider backoff.
    if (this.deadline !== null && this.pendingReset === resetMs && this.retryFloor <= this.deadline) return false;
    const jitter = Math.floor((this.options.random ?? Math.random)() * 6_000);
    if (!Number.isFinite(jitter) || jitter < 0 || jitter >= 6_000) return false;
    const at = Math.max(resetMs + 90_000, now, this.retryFloor) + 2_000 + jitter;
    this.controller?.abort();
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.pendingReset = resetMs;
    this.setDeadline(at);
    armRecoveryTimer(this.options, signal, Math.min(at - now, SIX_HOURS), () => {
      this.pendingReset = undefined;
      this.setDeadline(null);
      const fired = (this.options.now ?? Date.now)();
      // A suspended laptop or a backward wall-clock change must not send a stale/early turn.
      if (signal.aborted || !Number.isFinite(fired) || fired < at || fired - now > SIX_HOURS ||
          fired - resetMs > SIX_HOURS) return;
      if (this.options.canRun?.() === false || signal.aborted) return;
      this.sinceInput++;
      this.attemptsByWindow.set(resetMs, (this.attemptsByWindow.get(resetMs) ?? 0) + 1);
      void this.run(signal);
    });
    return true;
  }

  private async run(signal: AbortSignal): Promise<void> {
    try {
      await this.options.resume(signal);
    } catch (error) {
      if (!signal.aborted) this.options.onError?.(error);
    }
  }

  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.pendingReset = undefined;
    this.setDeadline(null);
  }

  onUserInput(): void {
    this.cancel();
    this.sinceInput = 0;
    // A human turn does not grant more automatic sends in the same reset window.
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.attemptsByWindow.clear();
  }
}
