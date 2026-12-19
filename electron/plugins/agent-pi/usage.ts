import type { SessionMetrics } from '../../../src/shared/types';

type Usage = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

type Limits = { size: number; reserve: number; enabled: boolean; model: string };

type Entry =
  | { type: 'message'; message: { role: string; stopReason?: string; usage?: Usage; model?: string; timestamp: number;
      toolCallId?: string; toolName?: string; isError?: boolean } }
  | { type: 'custom'; customType: string; data: Partial<Limits> & { estimate?: number; usage?: Usage; timestamp?: number;
      toolCallId?: string; toolName?: string; isError?: boolean; elapsedMs?: number; action?: string; ids?: string[] } };

type ToolRow = { name: string; count: number; errors: number; elapsedMs: number; timed: number };
type ToolEvent = { toolCallId?: string; toolName?: string; isError?: boolean; elapsedMs?: number };

const tokens = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
// Do not display a sub-99% result as having reached 99%. Always aggregate
// integer token counts first, including cache writes in fresh input.
const hitPct = (read: number, total: number) => total ? Math.floor(100_000 * read / total) / 1000 : 0;

export class PiUsage {
  metrics?: SessionMetrics;
  limits?: Limits;
  private first = true;
  private initial?: { received: number; cached: number };
  private conversationId: string;
  private readonly detail = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, compactions: 0, toolCalls: 0, toolErrors: 0 };
  private readonly video = { files: 0, input: 0, output: 0, cacheRead: 0 };
  private readonly counts = new Map<string, ToolRow>();
  private readonly timedCalls = new Map<string, { name: string; timed: boolean }>();
  private readonly folded = new Set<string>();

  constructor(conversationId: string) {
    this.conversationId = conversationId;
  }

  private get received() {
    return this.detail.input + this.detail.cacheRead + this.detail.cacheWrite;
  }

  private snapshot() {
    const first = this.initial;
    const afterFirstCacheHitPct = first && this.received > first.received
      ? hitPct(this.detail.cacheRead - first.cached, this.received - first.received) : undefined;
    return { ...this.detail, firstInput: first?.received, afterFirstCacheHitPct,
      folded: this.folded.size, video: { ...this.video },
      tools: [...this.counts.values()].map(tool => ({ ...tool })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)) };
  }

  private publish() {
    if (this.metrics) return this.metrics = { ...this.metrics, piStats: this.snapshot() };
  }

  private accumulate(usage: Usage) {
    this.detail.input += usage.input;
    this.detail.output += usage.output;
    this.detail.cacheRead += usage.cacheRead;
    this.detail.cacheWrite += usage.cacheWrite;
    this.initial ??= { received: this.received, cached: this.detail.cacheRead };
  }

  private tool(data: ToolEvent) {
    const { toolName: name, toolCallId: id, isError, elapsedMs } = data;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,96}$/.test(name) ||
        typeof id !== 'string' || !id || id.length > 512) return;
    const old = this.timedCalls.get(id);
    // The SDK result and the execution timing can arrive in either order.
    if (old && (old.name !== name || old.timed || !tokens(elapsedMs))) return;
    const row = this.counts.get(name) ?? { name, count: 0, errors: 0, elapsedMs: 0, timed: 0 };
    if (!old) {
      row.count++;
      this.detail.toolCalls++;
      if (isError) { row.errors++; this.detail.toolErrors++; }
    }
    if (tokens(elapsedMs)) {
      row.elapsedMs += elapsedMs;
      row.timed++;
    }
    this.timedCalls.set(id, { name, timed: tokens(elapsedMs) });
    this.counts.set(name, row);
    return this.publish();
  }

  record(entry: Entry) {
    if (entry.type === 'custom' && entry.customType === 'desk.pi.tool' && entry.data) return this.tool(entry.data);
    if (entry.type === 'custom' && entry.customType === 'desk.pi.fold') {
      const { action, ids } = entry.data ?? {};
      if (!Array.isArray(ids) || (action !== 'fold' && action !== 'restore')) return;
      for (const id of ids) if (typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)) {
        if (action === 'fold') this.folded.add(id);
        else this.folded.delete(id);
      }
      return this.publish();
    }
    if (entry.type === 'custom' && entry.customType === 'desk.pi.video') {
      const u = entry.data?.usage;
      if (!u || ![u.input, u.cacheRead, u.output].every(tokens)) return;
      this.video.files++;
      this.video.input += u.input;
      this.video.cacheRead += u.cacheRead;
      this.video.output += u.output;
      return this.publish();
    }
    if (entry.type === 'custom' && entry.customType === 'desk.pi.review') {
      // A separate reviewer consumes subscription tokens but has its own context.
      const usage = entry.data?.usage;
      const prior = this.metrics;
      if (!prior || !usage || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(tokens)) return;
      this.accumulate(usage);
      const spent = usage.input + usage.cacheWrite + usage.output;
      this.metrics = {
        ...prior, piStats: this.snapshot(), invocations: prior.invocations + 1, lastTurnCalls: prior.lastTurnCalls + 1,
        lastTurnOutput: prior.lastTurnOutput + usage.output, lastTurnTokens: prior.lastTurnTokens + spent,
        sessionCumulative: prior.sessionCumulative + spent,
        overallCacheHitPct: hitPct(this.detail.cacheRead, this.received),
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
    if (message.role === 'toolResult') return this.tool(message);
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
    if (compacted) this.detail.compactions++;
    if (usage) this.accumulate(usage);
    const current = estimate ?? received + output;
    const size = this.limits?.size ?? 0;
    const hitRate = hitPct(cacheRead, received);
    const calls = (previous?.invocations ?? 0) + (usage ? 1 : 0);
    const priorTurn = this.first || compacted ? undefined : previous;
    this.first = compacted;
    const recentTurns = [{
      invocation: calls, contextAtCall: received, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, cacheHitPct: hitRate, outputTokens: output,
      tokPerSec: null, compacted,
      cacheMiss: !compacted && !!previous && !previous.contextEstimated && received > 5000 && hitRate < 20,
    }, ...(previous?.recentTurns ?? []).slice(0, 19)];
    this.metrics = {
      conversationId: this.conversationId, piStats: this.snapshot(), model, invocations: calls, currentContext: current, contextWindow: size,
      contextEstimated: compacted, idleCompactionEnabled: false, isAutoCompactEnabled: this.limits?.enabled,
      autoCompactThreshold: this.limits?.enabled ? size - this.limits.reserve : undefined,
      usedPct: size ? Math.round(1000 * current / size) / 10 : 0, lastCacheRead: cacheRead, lastInputTokens: uncached,
      lastCacheHitPct: hitRate, lastCallAt: at ?? null, tokPerSec: null, recentTurns,
      lastTurnTokens: uncached + output + (priorTurn?.lastTurnTokens ?? 0),
      lastTurnCalls: (usage ? 1 : 0) + (priorTurn?.lastTurnCalls ?? 0),
      lastTurnOutput: output + (priorTurn?.lastTurnOutput ?? 0),
      sessionCumulative: (previous?.sessionCumulative ?? 0) + uncached + output,
      overallCacheHitPct: hitPct(this.detail.cacheRead, this.received),
      toolDeltas: [], quotaBuckets: [], quotaUpdatedAt: null,
    };
    return this.metrics;
  }
}
