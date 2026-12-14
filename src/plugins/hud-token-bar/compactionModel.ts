import { BUILTIN_PLUGIN_IDS as IDS } from '../../kernel/shared/types';
import { agentRpc } from '../../shared/agentProtocol';
import type { SessionMetrics } from '../../shared/types';

const optionalFlag = (value: unknown) => typeof value === 'boolean' ? value : undefined;

/** The two HUDs must use the same units. Never infer a provider threshold from contextWindow. */
export function resolveCompactionHud(
  adapterId: string,
  model: string,
  windowTokens: number,
  metrics?: Partial<SessionMetrics>,
  config?: Record<string, unknown>,
  now = Date.now()
) {
  const agy = adapterId === IDS.AGENT_AGY;
  const claude = adapterId === IDS.AGENT_CLAUDE;
  const known = agy || claude || adapterId === IDS.AGENT_CODEX;
  // Preserve the AGY policy for new tabs before their first metrics event.
  const gemini = agy && !/claude|gpt|\bo[134]\b/i.test(model) && (/gemini/i.test(model) || windowTokens >= 500_000);
  const k = Number(config?.autoCompactThresholdK);
  const legacyK = Number.isFinite(k) && k > 0 ? Math.min(500, Math.max(150, Math.round(k >= 10_000 ? k / 1000 : k))) : 400;
  const fallback = gemini && legacyK * 1000 < windowTokens ? legacyK * 1000 : undefined;
  const raw = metrics?.autoCompactThreshold ?? fallback;
  const valid = raw != null && Number.isFinite(raw) && raw > 0 && raw <= windowTokens;
  const auto = metrics?.isAutoCompactEnabled ??
    (agy ? (valid && config?.autoCompactEnabled !== false) : optionalFlag(config?.autoCompactEnabled)) ??
    (valid ? true : undefined);
  const threshold = auto && valid ? raw : undefined;
  const precompute = claude
    ? auto !== false && (metrics?.precomputeCompactionEnabled ?? optionalFlag(config?.precomputeCompactionEnabled))
    : undefined;
  const idle = agy && !auto ? false
    : metrics?.idleCompactionEnabled ?? optionalFlag(claude ? config?.idleCompaction : config?.idleCompactionEnabled);
  const state = metrics?.compactRecoveryState;
  const activity = state === 'waiting' || state === 'compacting' ? '문맥 복구 중…'
    : state === 'idle_compacting' ? '유휴 압축 중…'
    : state === 'post_turn_compacting' ? '자동 압축 중…' : undefined;
  const at = metrics?.limitAutoResumeAt;
  const resumeAt = known && at != null && Number.isSafeInteger(at) && at > now && at <= 8.64e15 ? at : undefined;
  const context = metrics?.currentContext;
  const remaining = threshold != null && context != null && Number.isFinite(context) && context >= 0
    ? Math.max(0, threshold - context) : undefined;
  return {
    auto, precompute, idle, threshold, activity, resumeAt, remaining,
    imminent: !activity && remaining != null && remaining < 30_000,
    thresholdPct: threshold != null ? threshold * 100 / windowTokens : undefined,
  };
}

export type CompactionHud = ReturnType<typeof resolveCompactionHud>;

/** The host matches the timestamp atomically; a late click cannot cancel the next prompt. */
export function resumeCancellation(adapterId: string, tabSessionId: string, cancelAutoResumeAt: number) {
  return { method: agentRpc(adapterId, 'prompt.cancel'), payload: { tabSessionId, cancelAutoResumeAt } };
}
