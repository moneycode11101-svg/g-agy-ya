import type {
  QuotaHealthState,
  QuotaScopeEvaluation,
  QuotaScopeKey,
} from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId } from '../../../src/shared/agentProtocol';
import type { AccountQuotaSnapshot, QuotaBucket, QuotaWindow } from '../../../src/shared/types';

const DEFAULT_WARNING_THRESHOLD_PCT = 70;
const DEFAULT_DANGER_THRESHOLD_PCT = 85;
const DEPLETED_USED_PCT = 99;
const DEPLETED_REMAINING_FRACTION = 0.01;
const UNUSED_REMAINING_FRACTION = 0.9999;
const PACE_WARNING_MARGIN_PCT = 10;

const FIVE_HOURS_SEC = 5 * 3600;
const SEVEN_DAYS_SEC = 7 * 86400;

function inferBucketWindow(b: QuotaBucket): QuotaWindow | undefined {
  if (b.window === '5h' || b.window === 'weekly' || b.window === 'monthly') return b.window;
  const s = b.id.toLowerCase();
  if (s.includes('5h') || s.includes('five')) return '5h';
  if (s.includes('week')) return 'weekly';
  if (s.includes('month') || s.includes('credit')) return 'monthly';
  return undefined;
}

function bucketUsedPct(b: QuotaBucket): number {
  if (b.remainingFraction == null || !Number.isFinite(b.remainingFraction)) return 0;
  return Math.min(100, Math.max(0, Math.round((1 - b.remainingFraction) * 100)));
}

function computePaceTickPctAt(
  win: QuotaWindow | undefined,
  resetTime: string | null,
  resetInSeconds: number | null,
  nowMs: number
): number | null {
  const totalSec = win === '5h' ? FIVE_HOURS_SEC : win === 'weekly' ? SEVEN_DAYS_SEC : 0;
  if (!totalSec) return null;
  let remSec: number | null = null;
  if (resetTime) {
    const ts = Date.parse(resetTime);
    if (!Number.isNaN(ts)) remSec = (ts - nowMs) / 1000;
  }
  if (remSec == null && resetInSeconds != null && Number.isFinite(resetInSeconds)) {
    remSec = resetInSeconds;
  }
  if (remSec == null) return null;
  const clampedRem = Math.max(0, Math.min(totalSec, remSec));
  const elapsedPct = Math.round((1 - clampedRem / totalSec) * 100);
  return Math.max(2, Math.min(98, elapsedPct));
}

function resolveBucketResetAtMs(b: QuotaBucket, nowMs: number): number | null {
  if (b.resetTime) {
    const ts = Date.parse(b.resetTime);
    if (Number.isFinite(ts)) return ts;
  }
  if (b.resetInSeconds != null && Number.isFinite(b.resetInSeconds)) {
    return nowMs + Math.max(0, b.resetInSeconds) * 1000;
  }
  return null;
}

function isAgyGeminiBucket(b: QuotaBucket): boolean {
  if (b.group === 'gemini') return true;
  if (b.group === 'claude' || b.group === 'codex') return false;
  return `${b.id} ${b.groupName || ''}`.toLowerCase().includes('gemini');
}

function selectBucketsForScope(
  adapterId: AgentAdapterId,
  quotaScope: QuotaScopeKey,
  buckets: readonly QuotaBucket[]
): QuotaBucket[] {
  if (adapterId === 'agent-agy') {
    if (quotaScope === 'gemini') {
      return buckets.filter((b) => isAgyGeminiBucket(b));
    }
    if (quotaScope === 'claude') {
      return buckets.filter((b) => !isAgyGeminiBucket(b) && b.group !== 'codex');
    }
    return buckets.filter((b) => b.group === quotaScope);
  }

  if (adapterId === 'agent-claude') {
    if (quotaScope === 'claude') {
      return buckets.filter((b) => !b.group || b.group === 'claude');
    }
    return buckets.filter((b) => b.group === quotaScope);
  }

  if (adapterId === 'agent-codex') {
    if (quotaScope === 'codex') {
      return buckets.filter((b) => !b.group || b.group === 'codex');
    }
    return buckets.filter((b) => b.group === quotaScope);
  }

  const defaultScope = inferQuotaScope(adapterId);
  return buckets.filter((b) => (b.group ? b.group === quotaScope : defaultScope === quotaScope));
}

const STATE_SEVERITY: Readonly<Record<QuotaHealthState, number>> = {
  unknown: -1,
  healthy: 0,
  warning: 1,
  danger: 2,
  depleted: 3,
};

/**
 * Maps `(adapterId, model)` to its 1:1 quota pool key, matching `hud-token-bar/quotaModel.ts`:
 * - `agent-codex` -> `'codex'`
 * - `agent-claude` -> `'claude'`
 * - `agent-agy` -> `'claude'` for Claude/GPT/o1/o3/o4 models, `'gemini'` otherwise
 */
export function inferQuotaScope(adapterId: AgentAdapterId, model?: string): QuotaScopeKey {
  if (adapterId === 'agent-codex') return 'codex';
  if (adapterId === 'agent-claude') return 'claude';
  const idLower = String(adapterId || '').toLowerCase();
  if (adapterId !== 'agent-agy') {
    if (idLower.includes('codex')) return 'codex';
    if (idLower.includes('claude')) return 'claude';
  }
  const m = String(model || '').toLowerCase();
  if (
    m.includes('claude') ||
    m.includes('gpt') ||
    m.includes('o1') ||
    m.includes('o3') ||
    m.includes('o4')
  ) {
    return 'claude';
  }
  return 'gemini';
}

/**
 * Pure quota scope health evaluator consistent with `hud-token-bar/quotaModel.ts`
 * (70% warning, pace + 10% warning, 85% danger, 99%+ / remainingFraction <= 0.01 depleted).
 */
export function evaluateQuotaScope(params: {
  adapterId: AgentAdapterId;
  quotaScope: QuotaScopeKey;
  snapshot: AccountQuotaSnapshot | null | undefined;
  warningThresholdPct?: number;
  dangerThresholdPct?: number;
  nowMs?: number;
}): QuotaScopeEvaluation {
  const { adapterId, quotaScope, snapshot } = params;
  const warningThresholdPct = params.warningThresholdPct ?? DEFAULT_WARNING_THRESHOLD_PCT;
  const dangerThresholdPct = params.dangerThresholdPct ?? DEFAULT_DANGER_THRESHOLD_PCT;
  const nowMs = params.nowMs ?? Date.now();
  const updatedAt = snapshot?.updatedAt ?? null;

  const rawBuckets = snapshot?.buckets;
  if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
    return {
      adapterId,
      quotaScope,
      state: 'unknown',
      maxUsedPct: null,
      hasWarning: false,
      hasDanger: false,
      resetAtMs: null,
      updatedAt,
    };
  }

  const scopedBuckets = selectBucketsForScope(adapterId, quotaScope, rawBuckets);
  const measurable = scopedBuckets.filter(
    (b) => b.remainingFraction != null && Number.isFinite(b.remainingFraction)
  );

  if (measurable.length === 0) {
    return {
      adapterId,
      quotaScope,
      state: 'unknown',
      maxUsedPct: null,
      hasWarning: false,
      hasDanger: false,
      resetAtMs: null,
      updatedAt,
    };
  }

  let overallState: QuotaHealthState = 'healthy';
  let maxUsedPct = 0;
  let hasWarning = false;
  let hasDanger = false;

  let worstSeverity = -1;
  let worstUsedPct = -1;
  let worstResetAtMs: number | null = null;

  for (const b of measurable) {
    const remaining = b.remainingFraction!;
    const usedPct = bucketUsedPct(b);
    if (usedPct > maxUsedPct) maxUsedPct = usedPct;

    const win = inferBucketWindow(b);
    const paceTick =
      remaining >= UNUSED_REMAINING_FRACTION
        ? null
        : computePaceTickPctAt(win, b.resetTime, b.resetInSeconds, nowMs);

    let bucketState: QuotaHealthState = 'healthy';
    if (usedPct >= DEPLETED_USED_PCT || remaining <= DEPLETED_REMAINING_FRACTION) {
      bucketState = 'depleted';
      hasDanger = true;
      hasWarning = true;
    } else if (usedPct >= dangerThresholdPct) {
      bucketState = 'danger';
      hasDanger = true;
      hasWarning = true;
    } else if (
      usedPct >= warningThresholdPct ||
      (paceTick != null && usedPct > paceTick + PACE_WARNING_MARGIN_PCT)
    ) {
      bucketState = 'warning';
      hasWarning = true;
    }

    const sev = STATE_SEVERITY[bucketState];
    if (sev > STATE_SEVERITY[overallState]) {
      overallState = bucketState;
    }

    const bucketResetAtMs = resolveBucketResetAtMs(b, nowMs);
    const isWorse =
      sev > worstSeverity ||
      (sev === worstSeverity && usedPct > worstUsedPct) ||
      (sev === worstSeverity &&
        usedPct === worstUsedPct &&
        bucketResetAtMs != null &&
        (worstResetAtMs == null || bucketResetAtMs > worstResetAtMs));

    if (isWorse) {
      worstSeverity = sev;
      worstUsedPct = usedPct;
      worstResetAtMs = bucketResetAtMs;
    }
  }

  return {
    adapterId,
    quotaScope,
    state: overallState,
    maxUsedPct,
    hasWarning,
    hasDanger,
    resetAtMs: worstResetAtMs,
    updatedAt,
  };
}

/**
 * Evaluates all active quota scopes across every adapter snapshot.
 * `agent-agy` splits into `'gemini'` and `'claude'` pools whenever present.
 */
export function evaluateAllQuotaScopes(
  snapshotsByAdapter: ReadonlyMap<string, AccountQuotaSnapshot>,
  opts?: { warningThresholdPct?: number; dangerThresholdPct?: number; nowMs?: number }
): QuotaScopeEvaluation[] {
  const results: QuotaScopeEvaluation[] = [];

  for (const [adapterId, snapshot] of snapshotsByAdapter.entries()) {
    if (adapterId === 'agent-agy') {
      const buckets = snapshot?.buckets ?? [];
      const hasGemini = buckets.some((b) => isAgyGeminiBucket(b));
      const hasClaude = buckets.some((b) => !isAgyGeminiBucket(b) && b.group !== 'codex');

      if (!hasGemini && !hasClaude) {
        results.push(
          evaluateQuotaScope({
            adapterId,
            quotaScope: 'gemini',
            snapshot,
            ...opts,
          })
        );
      } else {
        if (hasGemini) {
          results.push(
            evaluateQuotaScope({
              adapterId,
              quotaScope: 'gemini',
              snapshot,
              ...opts,
            })
          );
        }
        if (hasClaude) {
          results.push(
            evaluateQuotaScope({
              adapterId,
              quotaScope: 'claude',
              snapshot,
              ...opts,
            })
          );
        }
      }
      continue;
    }

    const scope = inferQuotaScope(adapterId);
    results.push(
      evaluateQuotaScope({
        adapterId,
        quotaScope: scope,
        snapshot,
        ...opts,
      })
    );
  }

  return results;
}
