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
  private accepted = false;
  private marker = false;
  private complete = false;
  private interrupted = false;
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

  async waitForStop(): Promise<boolean> {
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.result.then(() => true),
        new Promise<boolean>(resolve => { guard = setTimeout(() => resolve(false), 2000); }),
      ]);
    } finally {
      clearTimeout(guard);
    }
  }

  start(): void {
    if (this.signal.aborted) return this.finish(false);
    this.timer = setTimeout(() => {
      // An unresolved remote writer must not be overlapped by a second attempt.
      if (!this.signal.aborted) this.stopRetry(false);
      this.interrupt();
      this.finish(false);
    }, 120_000);
    this.timer.unref?.();
    this.signal.addEventListener('abort', this.interrupt, { once: true });
    void this.client.request('thread/compact/start', { threadId: this.threadId }, 30_000).then(() => {
      this.accepted = true;
      this.tryComplete();
    }, (err: unknown) => {
      const unsupported = (err as {code?: number})?.code === -32601 ||
        /method not found|unknown method|unsupported method/i.test(String(err));
      // Rejected submission may mean unsupported, unauthorized, throttled or busy.
      if (!this.signal.aborted) this.stopRetry(unsupported);
      this.interrupt();
      this.finish(false);
    });
  }

  private interrupt = (): void => {
    if (!this.turnId || this.complete || this.interrupted || !this.client.isAlive) return;
    this.interrupted = true;
    void this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000).catch(() => {});
  };

  dispose(): void {
    this.interrupt();
    this.finish(false);
  }

  private tryComplete(): void {
    if (!this.accepted || !this.complete) return;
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
    const turn = params.turn as { id?: string; status?: string; error?: unknown } | undefined;
    const id = turn?.id || params.turnId;
    if (method === 'turn/started' && typeof id === 'string' && id) {
      if (this.turnId) return this.turnId === id;
      this.turnId = id;
      if (this.signal.aborted) this.interrupt();
      return true;
    }
    if (!this.turnId || (id && id !== this.turnId)) return false;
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
      if (method !== 'item/started' && !item?.error && item?.status !== 'failed') this.marker = true;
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
