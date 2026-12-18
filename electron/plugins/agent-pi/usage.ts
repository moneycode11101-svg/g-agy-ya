import type { SessionMetrics } from '../../../src/shared/types';

export interface PiUsage {
  type: 'tokens';
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  size: number;
}

export function addUsage(previous: SessionMetrics | undefined, conversationId: string, model: string, usage: PiUsage, first: boolean): SessionMetrics {
  const { cacheRead, output, size } = usage;
  const uncached = usage.input + usage.cacheWrite;
  const input = uncached + cacheRead;
  const hitRate = input ? Math.round(100 * cacheRead / input) : 0;
  const calls = (previous?.invocations ?? 0) + 1;
  const current = input + output;
  const recentTurns = [...(previous?.recentTurns ?? []).slice(-19), {
    invocation: calls, contextAtCall: input, cacheHitPct: hitRate, outputTokens: output,
    tokPerSec: null, compacted: false, cacheMiss: !cacheRead,
  }];
  return {
    conversationId, model, invocations: calls, currentContext: current, contextWindow: size,
    usedPct: size ? Math.round(100 * current / size) : 0, lastCacheRead: cacheRead, lastInputTokens: uncached,
    lastCacheHitPct: hitRate, lastCallAt: Date.now(), tokPerSec: null, recentTurns,
    lastTurnTokens: uncached + output + (first ? 0 : previous?.lastTurnTokens ?? 0),
    lastTurnCalls: 1 + (first ? 0 : previous?.lastTurnCalls ?? 0),
    lastTurnOutput: output + (first ? 0 : previous?.lastTurnOutput ?? 0),
    sessionCumulative: (previous?.sessionCumulative ?? 0) + uncached + output,
    overallCacheHitPct: Math.round(((previous?.overallCacheHitPct ?? 0) * (calls - 1) + hitRate) / calls),
    toolDeltas: [], quotaBuckets: [], quotaUpdatedAt: null,
  };
}
