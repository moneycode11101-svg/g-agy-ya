import { armRecoveryTimer, type RecoveryClock } from './contextRecovery';

type TurnId = string | number;

interface IdleSettings {
  minTokens?: number;
  ttlMs?: number;
  delayMs?: number;
}

export interface IdleCompactionOptions extends RecoveryClock, IdleSettings {
  compact: (signal: AbortSignal) => void | Promise<void>;
  canRun?: () => boolean;
  onScheduled?: (at: number | null) => void;
}

export interface IdleCompactionTurn extends IdleSettings {
  turnId: TurnId;
  tokens: number;
  active?: boolean;
}

/** One timer for the last completed turn. Repeated metrics never move its deadline. */
export class IdleCompactionScheduler {
  private controller?: AbortController;
  private turn?: TurnId;
  private deadline: number | null = null;
  private disposed = false;
  private readonly compacted = new Set<TurnId>();

  constructor(private readonly options: IdleCompactionOptions) {}

  get scheduledAt(): number | null { return this.deadline; }

  private setDeadline(at: number | null): void {
    if (this.deadline === at) return;
    this.deadline = at;
    this.options.onScheduled?.(at);
  }

  schedule(input: IdleCompactionTurn): boolean {
    if (this.disposed) return false;
    const floor = Math.max(100_000, input.minTokens ?? this.options.minTokens ?? 200_000);
    const delay = input.delayMs ?? this.options.delayMs ?? Math.floor((input.ttlMs ?? this.options.ttlMs ?? 3_600_000) * 0.9);
    if (input.active || !Number.isFinite(input.tokens) || !Number.isFinite(floor) ||
        input.tokens < floor || !Number.isFinite(delay) || delay < 0 || delay > 2_147_483_647) {
      this.cancel();
      return false;
    }
    if (this.compacted.has(input.turnId) || this.turn === input.turnId) return false;
    this.cancel();
    this.controller = new AbortController();
    const { signal } = this.controller;
    const at = (this.options.now ?? Date.now)() + delay;
    this.turn = input.turnId;
    this.setDeadline(at);
    armRecoveryTimer(this.options, signal, delay, () => {
      this.setDeadline(null);
      const drift = (this.options.now ?? Date.now)() - at;
      // Real setTimeout (monotonic) can fire 1-2ms ahead of quantized Date.now().
      const earlyToleranceMs = this.options.now ? 0 : 50;
      if (signal.aborted || !Number.isFinite(drift) || drift < -earlyToleranceMs || drift > 60_000) return;
      if (this.options.canRun?.() === false || signal.aborted) return;
      this.compacted.add(input.turnId);
      void this.run(signal);
    });
    return true;
  }

  private async run(signal: AbortSignal): Promise<void> {
    try {
      await this.options.compact(signal);
    } catch (error) {
      if (!signal.aborted) this.options.onError?.(error);
    }
  }

  markCompacted(turnId: TurnId): void {
    this.compacted.add(turnId);
    // A native or foreground compaction supersedes our pending idle work.
    if (this.turn === turnId && this.deadline !== null) this.cancel();
  }

  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.turn = undefined;
    this.setDeadline(null);
  }

  onUserInput(): void { this.cancel(); }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.compacted.clear();
  }
}
