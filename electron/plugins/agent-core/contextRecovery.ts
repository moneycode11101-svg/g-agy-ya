/** Session-scoped recovery. Only a human turn replenishes the attempt budget. */
export const CONTEXT_CONTINUE_MESSAGE =
  'The context window filled up while you were working, so the conversation was compacted. Please continue from where you left off.';

export type ContextRecoveryState = 'idle' | 'waiting' | 'compacting' | 'compacted' | 'spent' | 'stopped';

export interface CompactResult {
  success: boolean;
  preTokens?: number;
  postTokens?: number;
}

export interface RecoveryClock {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: any) => void;
  onError?: (error: unknown) => void;
}

// The signal guards a callback even if the timer has already reached the event queue.
export function armRecoveryTimer(clock: RecoveryClock, signal: AbortSignal, ms: number, run: () => void): void {
  if (signal.aborted) return;
  const clear = () => {
    if (clock.clearTimer) clock.clearTimer(handle);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  };
  let fired = false;
  const handle = (clock.setTimer ?? setTimeout)(() => {
    if (fired) return;
    fired = true;
    signal.removeEventListener('abort', clear);
    if (!signal.aborted) run();
  }, ms);
  if (signal.aborted) clear();
  else if (!fired) signal.addEventListener('abort', clear, { once: true });
  (handle as { unref?: () => void } | undefined)?.unref?.();
}

const overflow = /\b(?:prompt (?:is )?too long|context_length_exceeded|context_overflow|prompt_too_long|contextWindowExceeded|maximum context length|context window exceeded)\b/i;

export function isContextOverflow(error: unknown): boolean {
  // Inspect error envelopes, not the request, transcript or arbitrary tool output.
  function matches(value: unknown, depth: number): boolean {
    if (typeof value === 'string') return overflow.test(value);
    if (!value || typeof value !== 'object' || depth === 0) return false;
    const fields = value as Record<string, unknown>;
    return ['message', 'code', 'type', 'error', 'cause', 'detail', 'data'].some(
      key => matches(fields[key], depth - 1),
    );
  }
  return matches(error, 4);
}

export function isEffectiveCompaction(result: CompactResult): boolean {
  if (result?.success !== true) return false;
  const { preTokens, postTokens } = result;
  // Some SDKs acknowledge compaction without publishing token counts.
  if ([preTokens, postTokens].some(n => n !== undefined && (!Number.isFinite(n) || n < 0))) return false;
  return !(preTokens !== undefined && preTokens > 0 && postTokens !== undefined && postTokens >= preTokens * 0.95);
}

export interface ContextRecoveryOptions extends RecoveryClock {
  compact: (signal: AbortSignal) => Promise<CompactResult> | CompactResult;
  resume: (message: string, signal: AbortSignal) => void | Promise<void>;
  canRun?: () => boolean;
  onState?: (state: ContextRecoveryState) => void;
  delayMs?: number;
}

export class ContextRecovery {
  private current: ContextRecoveryState = 'idle';
  private count = 0;
  private controller?: AbortController;
  private disposed = false;

  constructor(private readonly options: ContextRecoveryOptions) {}

  get state(): ContextRecoveryState { return this.current; }
  get attempts(): number { return this.count; }

  private transition(state: ContextRecoveryState): void {
    if (this.current === state) return;
    this.current = state;
    this.options.onState?.(state);
  }

  handleError(error: unknown): boolean {
    if (this.disposed || this.current === 'stopped' || !isContextOverflow(error)) return false;
    // One provider failure may be reported via both an event and a rejected promise.
    if (this.current === 'waiting' || this.current === 'compacting') return true;
    return this.schedule();
  }

  private schedule(): boolean {
    if (this.count >= 2) {
      this.transition('spent');
      return false;
    }
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.transition('waiting');
    armRecoveryTimer(this.options, signal, Math.max(0, this.options.delayMs ?? 1500), () => {
      void this.run(signal);
    });
    return true;
  }

  private ready(signal: AbortSignal): boolean {
    if (signal.aborted || this.controller?.signal !== signal) return false;
    const allowed = this.options.canRun?.() !== false;
    if (signal.aborted || this.controller?.signal !== signal) return false;
    if (!allowed) this.cancel();
    return allowed;
  }

  private async run(signal: AbortSignal): Promise<void> {
    if (!this.ready(signal)) return;
    this.count++;
    this.transition('compacting');
    if (signal.aborted) return;
    let effective = false;
    try {
      effective = isEffectiveCompaction(await this.options.compact(signal));
    } catch (error) {
      if (!signal.aborted) this.options.onError?.(error);
    }
    if (signal.aborted) return;
    if (!effective) {
      this.schedule();
      return;
    }
    if (!this.ready(signal)) return;
    this.transition('compacted');
    if (signal.aborted || this.controller?.signal !== signal) return;
    // A rejected continuation must not automatically repeat a possibly delivered message.
    try {
      await this.options.resume(CONTEXT_CONTINUE_MESSAGE, signal);
    } catch (error) {
      if (signal.aborted || this.controller?.signal !== signal) return;
      this.transition('stopped');
      this.options.onError?.(error);
    }
  }

  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.transition('stopped');
  }

  onUserInput(): void {
    if (this.disposed) return;
    this.controller?.abort();
    this.controller = undefined;
    this.count = 0;
    this.transition('idle');
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}
