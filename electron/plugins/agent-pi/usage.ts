import type { SessionMetrics } from '../../../src/shared/types';

type Usage = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

type Limits = { size: number; reserve: number; enabled: boolean; model: string };

type Entry =
  | { type: 'message'; message: { role: string; stopReason?: string; usage?: Usage; model?: string; timestamp: number } }
  | { type: 'custom'; customType: string; data: Partial<Limits> & { estimate?: number; usage?: Usage; timestamp?: number } };

const tokens = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export class PiUsage {
  metrics?: SessionMetrics;
  limits?: Limits;
  private first = true;
  private cached = 0;
  private received = 0;
  private conversationId: string;

  constructor(conversationId: string) {
    this.conversationId = conversationId;
  }

  record(entry: Entry) {
    if (entry.type === 'custom' && entry.customType === 'desk.pi.review') {
      // A separate reviewer consumes subscription tokens but has its own context.
      const usage = entry.data?.usage;
      const prior = this.metrics;
      if (!prior || !usage || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(tokens)) return;
      const spent = usage.input + usage.cacheWrite + usage.output;
      this.cached += usage.cacheRead;
      this.received += usage.input + usage.cacheWrite + usage.cacheRead;
      this.metrics = {
        ...prior, invocations: prior.invocations + 1, lastTurnCalls: prior.lastTurnCalls + 1,
        lastTurnOutput: prior.lastTurnOutput + usage.output, lastTurnTokens: prior.lastTurnTokens + spent,
        sessionCumulative: prior.sessionCumulative + spent,
        overallCacheHitPct: this.received ? Math.round(100 * this.cached / this.received) : 0,
      };
      return this.metrics;
    }
    if (entry.type === 'custom' && entry.customType === 'desk.pi.context') {
      const data = entry.data;
      if (!data || !tokens(data.size) || !data.size || !tokens(data.reserve) ||
          typeof data.enabled !== 'boolean' || typeof data.model !== 'string') return;
      this.limits = { size: data.size, reserve: data.reserve, enabled: data.enabled, model: data.model };
      if (data.estimate !== undefined && tokens(data.estimate)) {
        return this.update(data.usage, data.model, data.timestamp, data.estimate);
      }
      return;
    }
    if (entry.type !== 'message') return;
    const message = entry.message;
    if (message.role === 'user') this.first = true;
    if (message.role !== 'assistant' || message.stopReason === 'aborted' || message.stopReason === 'error') return;
    return this.update(message.usage, this.limits?.model ?? message.model ?? '', message.timestamp);
  }

  private update(usage: Usage | undefined, model: string, at?: number, estimate?: number) {
    const previous = this.metrics;
    const { input, cacheRead, cacheWrite, output } = usage ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    if (![input, cacheRead, cacheWrite, output].every(tokens)) return;
    const uncached = input + cacheWrite;
    const received = uncached + cacheRead;
    const compacted = estimate !== undefined;
    if (!compacted && !received && !output) return;
    const current = estimate ?? received + output;
    const size = this.limits?.size ?? 0;
    const hitRate = received ? Math.round(100 * cacheRead / received) : 0;
    const calls = (previous?.invocations ?? 0) + (usage ? 1 : 0);
    this.cached += cacheRead;
    this.received += received;
    const priorTurn = this.first || compacted ? undefined : previous;
    this.first = compacted;
    const recentTurns = [{
      invocation: calls, contextAtCall: received, cacheHitPct: hitRate, outputTokens: output,
      tokPerSec: null, compacted,
      cacheMiss: !compacted && !!previous && !previous.contextEstimated && received > 5000 && hitRate < 20,
    }, ...(previous?.recentTurns ?? []).slice(0, 19)];
    this.metrics = {
      conversationId: this.conversationId, model, invocations: calls, currentContext: current, contextWindow: size,
      contextEstimated: compacted, idleCompactionEnabled: false, isAutoCompactEnabled: this.limits?.enabled,
      autoCompactThreshold: this.limits?.enabled ? size - this.limits.reserve : undefined,
      usedPct: size ? Math.round(1000 * current / size) / 10 : 0, lastCacheRead: cacheRead, lastInputTokens: uncached,
      lastCacheHitPct: hitRate, lastCallAt: at ?? null, tokPerSec: null, recentTurns,
      lastTurnTokens: uncached + output + (priorTurn?.lastTurnTokens ?? 0),
      lastTurnCalls: (usage ? 1 : 0) + (priorTurn?.lastTurnCalls ?? 0),
      lastTurnOutput: output + (priorTurn?.lastTurnOutput ?? 0),
      sessionCumulative: (previous?.sessionCumulative ?? 0) + uncached + output,
      overallCacheHitPct: this.received ? Math.round(100 * this.cached / this.received) : 0,
      toolDeltas: [], quotaBuckets: [], quotaUpdatedAt: null,
    };
    return this.metrics;
  }
}
