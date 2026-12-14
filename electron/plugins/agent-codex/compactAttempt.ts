import type { CompactResult } from '../agent-core/contextRecovery';
import { isCodexUsageLimitError } from './usageLimitTracker';
import type { CodexAppServerClient } from './rpcClient';

/**
 * thread/compact/start acknowledges submission, not success. Join its RPC acknowledgement,
 * native compaction marker, fresh token usage and matching terminal turn notification.
 * Never send "/compact" as ordinary user text to an older server.
 */
export class CodexCompactAttempt {
  private resolve!: (result: CompactResult) => void;
  readonly result = new Promise<CompactResult>(resolve => { this.resolve = resolve; });
  private timer?: ReturnType<typeof setTimeout>;
  private submitted = false;
  private settled = false;
  private accepted = false;
  private marker = false;
  private complete = false;
  private interrupted = false;
  private interruptSent = false;
  private postTokens?: number;
  private turnId?: string;

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly threadId: string,
    private readonly preTokens: number,
    private readonly signal: AbortSignal,
    private readonly stopRetry: (unsupported: boolean) => void,
    readonly idle: boolean,
  ) {}

  get id(): string | undefined { return this.turnId; }
  get unconfirmedWriter(): boolean { return this.submitted && (!this.complete || !this.accepted); }

  async waitForStop(): Promise<boolean> {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.result.then(() => !this.unconfirmedWriter),
        new Promise<boolean>(resolve => { guard = setTimeout(() => resolve(false), 2000); }),
      ]);
    } finally {
      clearTimeout(guard);
    }
  }

  start(): void {
    if (this.submitted || this.settled) return;
    if (this.signal.aborted) return this.finish(false);
    this.submitted = true;
    this.timer = setTimeout(() => {
      // An unresolved remote writer must not be overlapped by a second attempt.
      if (!this.signal.aborted) this.stopRetry(false);
      this.interrupt();
      this.finish(false);
    }, 120_000);
    this.timer.unref?.();
    this.signal.addEventListener('abort', this.interrupt, { once: true });
    void this.client.request<{ turn?: { id?: string }; turnId?: string }>(
      'thread/compact/start', { threadId: this.threadId }, 30_000,
    ).then(ack => {
      if (this.settled) return;
      const id = ack?.turn?.id || ack?.turnId;
      if (id && this.turnId && this.turnId !== id) {
        this.complete = false;
        this.finish(false);
        this.stopRetry(false);
        return;
      }
      if (id) this.turnId = id;
      this.accepted = true;
      if (this.signal.aborted) this.interrupt();
      this.tryComplete();
    }, (err: unknown) => {
      if (this.settled) return;
      const code = (err as {code?: number})?.code;
      const unsupported = code === -32601 ||
        /method not found|unknown method|unsupported method/i.test(String(err));
      if (!this.turnId && (typeof code === 'number' || unsupported)) this.submitted = false;
      if (!this.signal.aborted) this.stopRetry(unsupported);
      this.interrupt();
      this.finish(false);
    });
  }

  private interrupt = (): void => {
    if (this.settled || !this.accepted || !this.turnId || this.complete || this.interruptSent || !this.client.isAlive) return;
    this.interruptSent = true;
    this.interrupted = true;
    void this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000).catch(() => {});
  };

  dispose(): void {
    this.interrupt();
    this.finish(false);
  }

  private tryComplete(): void {
    if (!this.complete || this.settled || !this.accepted) return;
    if (this.signal.aborted) return this.finish(false);
    if (this.marker && !this.interrupted && this.preTokens > 0 && this.postTokens === undefined) {
      // Some transports flush usage just after the terminal notification. Wait a bounded
      // interval for that exact turn; stale totals and an RPC ACK do not count as shrinkage.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.finish(false), 500);
      this.timer.unref?.();
      return;
    }
    this.finish(this.marker);
  }

  private finish(success: boolean): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.interrupt);
    this.resolve({
      success: success && !this.signal.aborted && !this.interrupted,
      preTokens: this.preTokens,
      postTokens: this.postTokens,
    });
  }

  /** Called only for this thread, while no foreground turn owns the writer. */
  handle(method: string, params: Record<string, unknown>): boolean {
    if (!this.submitted || this.settled || (params.threadId != null && params.threadId !== this.threadId)) return false;
    const turn = params.turn as { id?: string; status?: string; error?: unknown } | undefined;
    const id = turn?.id || params.turnId;
    if (method === 'turn/started' && typeof id === 'string' && id) {
      if (this.turnId) return this.turnId === id;
      this.turnId = id;
      if (this.signal.aborted) this.interrupt();
      return true;
    }
    if (!this.turnId || id !== this.turnId) return false;
    if (method === 'thread/tokenUsage/updated' && id === this.turnId) {
      const usage = params.tokenUsage as {last?: {totalTokens?: number}} | undefined;
      const count = usage?.last?.totalTokens;
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        this.postTokens = count;
        this.tryComplete();
      }
      return false; // Also update the bridge's normal accounting.
    }
    const item = params.item as {type?: string; status?: string; error?: unknown} | undefined;
    if (method === 'thread/compacted' ||
        ((method === 'item/started' || method === 'item/completed') && item?.type === 'contextCompaction')) {
      if (item?.error || item?.status === 'failed' || item?.status === 'interrupted') this.interrupted = true;
      else if (method !== 'item/started') this.marker = true;
      return true;
    }
    const error = (turn?.error ?? params.error) as {message?: string; codexErrorInfo?: unknown} | undefined;
    if (!this.signal.aborted && !params.willRetry && error &&
        (isCodexUsageLimitError(error.message, error.codexErrorInfo) ||
          /retry[- ]after|unauthorized|authentication required/i.test(String(error.message)))) {
      this.stopRetry(false);
    }
    if (method === 'error') {
      if (!params.willRetry) this.interrupted = true;
      return true;
    }
    if (method === 'turn/completed' && id === this.turnId) {
      if (this.complete) return true;
      this.complete = true;
      if (turn?.status !== 'completed' || turn?.error) this.interrupted = true;
      this.tryComplete();
      return true;
    }
    return false;
  }
}
