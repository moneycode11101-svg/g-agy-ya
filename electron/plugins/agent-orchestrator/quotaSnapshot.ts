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
const MIN_REMAINING_DAYS_FLOOR = 0.25; // 6 hours floor so imminent reset stays bounded (~4x cap)
const MAX_ABUNDANCE_RATIO = 4.0;

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function isModelScopedSubBucket(b: QuotaBucket): boolean {
  return /^claude-weekly-.+/.test(b.id) || b.id === 'codex-credits' || b.id.endsWith('-credits');
}

/**
 * Computes composite 0..100 abundance (inverse opportunity cost) score from
 * 5-hour and weekly quota windows. Higher score = cheaper/more abundant to use right now.
 * - Expiring weekly surplus (high remaining % with little time until reset) approaches 95..100.
 * - Over-burning weekly pace (<1.0x daily budget) drops steeply.
 * - Tight 5-hour window (<30% remaining) gates the score down regardless of weekly surplus.
 */
export function computeQuotaAbundanceMetrics(params: {
  fiveHourRemainingFraction: number | null;
  weeklyRemainingFraction: number | null;
  weeklyResetAtMs: number | null;
  nowMs: number;
  state: QuotaHealthState;
}): {
  weeklyPaceDeltaPct: number | null;
  weeklyAbundanceRatio: number | null;
  abundanceScore: number | null;
} {
  const { fiveHourRemainingFraction, weeklyRemainingFraction, weeklyResetAtMs, nowMs, state } = params;

  if (state === 'unknown' && fiveHourRemainingFraction == null && weeklyRemainingFraction == null) {
    return { weeklyPaceDeltaPct: null, weeklyAbundanceRatio: null, abundanceScore: null };
  }

  let weeklyPaceDeltaPct: number | null = null;
  let weeklyAbundanceRatio: number | null = null;
  let weeklyScore: number | null = null;

  if (weeklyRemainingFraction != null && Number.isFinite(weeklyRemainingFraction)) {
    const remW = clamp(weeklyRemainingFraction, 0, 1);
    if (remW <= DEPLETED_REMAINING_FRACTION) {
      weeklyAbundanceRatio = 0;
      weeklyScore = 0;
    } else if (weeklyResetAtMs != null && Number.isFinite(weeklyResetAtMs)) {
      const remSecRaw = (weeklyResetAtMs - nowMs) / 1000;
      const remDays = clamp(remSecRaw / 86_400, MIN_REMAINING_DAYS_FLOOR, 7.0);
      const ratio = clamp((remW * 7.0) / remDays, 0, MAX_ABUNDANCE_RATIO);
      weeklyAbundanceRatio = Math.round(ratio * 100) / 100;

      const clampedRemSec = clamp(remSecRaw, 0, SEVEN_DAYS_SEC);
      const elapsedPct = Math.round((1 - clampedRemSec / SEVEN_DAYS_SEC) * 100);
      const usedPct = Math.round((1 - remW) * 100);
      weeklyPaceDeltaPct = elapsedPct - usedPct;

      weeklyScore =
        ratio <= 1.0
          ? 55 * Math.pow(ratio, 1.15)
          : 55 + 45 * (1 - Math.exp(-0.85 * (ratio - 1.0)));
    } else {
      const ratio = clamp(remW / 0.5, 0, 2.0);
      weeklyAbundanceRatio = Math.round(ratio * 100) / 100;
      weeklyScore =
        ratio <= 1.0
          ? 55 * Math.pow(ratio, 1.15)
          : 55 + 45 * (1 - Math.exp(-0.85 * (ratio - 1.0)));
    }
  }

  if (state === 'depleted') {
    return {
      weeklyPaceDeltaPct,
      weeklyAbundanceRatio,
      abundanceScore: 0,
    };
  }

  let fiveHourScore: number | null = null;
  let fiveHourGateMultiplier = 1.0;

  if (fiveHourRemainingFraction != null && Number.isFinite(fiveHourRemainingFraction)) {
    const rem5h = clamp(fiveHourRemainingFraction, 0, 1);
    fiveHourScore = rem5h * 100;
    if (rem5h <= DEPLETED_REMAINING_FRACTION) {
      fiveHourGateMultiplier = 0;
    } else if (rem5h < 0.15) {
      fiveHourGateMultiplier = 0.25 * (rem5h / 0.15);
    } else if (rem5h < 0.30) {
      fiveHourGateMultiplier = 0.25 + 0.75 * ((rem5h - 0.15) / 0.15);
    } else {
      fiveHourGateMultiplier = 1.0;
    }
  }

  let rawScore: number;
  if (weeklyScore != null && fiveHourScore != null) {
    rawScore = 0.70 * weeklyScore + 0.30 * fiveHourScore;
  } else if (weeklyScore != null) {
    rawScore = weeklyScore;
  } else if (fiveHourScore != null) {
    rawScore = fiveHourScore;
  } else {
    return { weeklyPaceDeltaPct, weeklyAbundanceRatio, abundanceScore: null };
  }

  const gated = rawScore * fiveHourGateMultiplier;
  return {
    weeklyPaceDeltaPct,
    weeklyAbundanceRatio,
    abundanceScore: Math.round(clamp(gated, 0, 100)),
  };
}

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

  if (adapterId === 'agent-codex' || adapterId === 'agent-pi') {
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
  if (adapterId === 'agent-codex' || adapterId === 'agent-pi') return 'codex';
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

function evaluateMeasurableBuckets(params: {
  adapterId: AgentAdapterId;
  quotaScope: QuotaScopeKey;
  measurable: readonly QuotaBucket[];
  warningThresholdPct: number;
  dangerThresholdPct: number;
  nowMs: number;
  updatedAt: string | null;
}): QuotaScopeEvaluation {
  const {
    adapterId,
    quotaScope,
    measurable,
    warningThresholdPct,
    dangerThresholdPct,
    nowMs,
    updatedAt,
  } = params;

  let overallState: QuotaHealthState = 'healthy';
  let maxUsedPct = 0;
  let hasWarning = false;
  let hasDanger = false;

  let worstSeverity = -1;
  let worstUsedPct = -1;
  let worstResetAtMs: number | null = null;

  let fiveHourRemFraction: number | null = null;
  let fiveHourResetAtMs: number | null = null;
  let primaryWeeklyRemFraction: number | null = null;
  let primaryWeeklyResetAtMs: number | null = null;
  let fallbackWeeklyRemFraction: number | null = null;
  let fallbackWeeklyResetAtMs: number | null = null;

  for (const b of measurable) {
    const remaining = b.remainingFraction!;
    const usedPct = bucketUsedPct(b);
    if (usedPct > maxUsedPct) maxUsedPct = usedPct;

    const win = inferBucketWindow(b);
    const bucketResetAtMs = resolveBucketResetAtMs(b, nowMs);

    if (win === '5h' && fiveHourRemFraction == null) {
      fiveHourRemFraction = clamp(remaining, 0, 1);
      fiveHourResetAtMs = bucketResetAtMs;
    } else if (win === 'weekly') {
      if (!isModelScopedSubBucket(b) && primaryWeeklyRemFraction == null) {
        primaryWeeklyRemFraction = clamp(remaining, 0, 1);
        primaryWeeklyResetAtMs = bucketResetAtMs;
      } else if (fallbackWeeklyRemFraction == null) {
        fallbackWeeklyRemFraction = clamp(remaining, 0, 1);
        fallbackWeeklyResetAtMs = bucketResetAtMs;
      }
    }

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

  const weeklyRemFraction = primaryWeeklyRemFraction ?? fallbackWeeklyRemFraction;
  const weeklyResetAtMs = primaryWeeklyRemFraction != null ? primaryWeeklyResetAtMs : fallbackWeeklyResetAtMs;
  const abundance = computeQuotaAbundanceMetrics({
    fiveHourRemainingFraction: fiveHourRemFraction,
    weeklyRemainingFraction: weeklyRemFraction,
    weeklyResetAtMs,
    nowMs,
    state: overallState,
  });

  return {
    adapterId,
    quotaScope,
    state: overallState,
    maxUsedPct,
    hasWarning,
    hasDanger,
    resetAtMs: worstResetAtMs,
    updatedAt,
    fiveHourRemainingPct: fiveHourRemFraction != null ? Math.round(fiveHourRemFraction * 100) : null,
    fiveHourResetAtMs,
    weeklyRemainingPct: weeklyRemFraction != null ? Math.round(weeklyRemFraction * 100) : null,
    weeklyResetAtMs,
    weeklyPaceDeltaPct: abundance.weeklyPaceDeltaPct,
    weeklyAbundanceRatio: abundance.weeklyAbundanceRatio,
    abundanceScore: abundance.abundanceScore,
  };
}

export function rankQuotaAccounts(
  snapshot: AccountQuotaSnapshot | null | undefined,
  opts: {
    adapterId?: AgentAdapterId;
    quotaScope?: QuotaScopeKey;
    warningThresholdPct?: number;
    dangerThresholdPct?: number;
    nowMs?: number;
  } = {}
) {
  const adapterId = opts.adapterId ?? snapshot?.adapterId ?? 'agent-codex';
  const quotaScope = opts.quotaScope ?? inferQuotaScope(adapterId);
  const nowMs = opts.nowMs ?? Date.now();
  const measurable = selectBucketsForScope(adapterId, quotaScope, snapshot?.buckets ?? [])
    .filter(b => b.remainingFraction != null && Number.isFinite(b.remainingFraction));
  const byAccount = new Map<string, QuotaBucket[]>();
  for (const b of measurable) {
    if (!b.accountId) continue;
    const list = byAccount.get(b.accountId) || [];
    list.push(b);
    byAccount.set(b.accountId, list);
  }

  const evals = Array.from(byAccount, ([accountId, buckets]) => {
    const account = snapshot?.accounts?.find(a => a.id === accountId);
    return {
      accountId,
      homePath: account?.homePath ?? buckets[0]?.accountHome,
      planTier: account?.planTier ?? buckets[0]?.accountPlan,
      ...evaluateMeasurableBuckets({
        adapterId, quotaScope, measurable: buckets, nowMs, updatedAt: snapshot?.updatedAt ?? null,
        warningThresholdPct: opts.warningThresholdPct ?? DEFAULT_WARNING_THRESHOLD_PCT,
        dangerThresholdPct: opts.dangerThresholdPct ?? DEFAULT_DANGER_THRESHOLD_PCT,
      }),
    };
  });
  evals.sort((a, b) => {
    const sevDiff = STATE_SEVERITY[a.state] - STATE_SEVERITY[b.state];
    if (sevDiff !== 0) return sevDiff;
    const scoreA = a.abundanceScore ?? -1;
    const scoreB = b.abundanceScore ?? -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return (a.maxUsedPct ?? 100) - (b.maxUsedPct ?? 100);
  });
  return evals;
}

/**
 * Pure quota scope health evaluator consistent with `hud-token-bar/quotaModel.ts`
 * (70% warning, pace + 10% warning, 85% danger, 99%+ / remainingFraction <= 0.01 depleted).
 * When multiple distinct `accountId`s are present (e.g. Codex acct1 + acct2), evaluates each
 * account independently and returns the healthiest available account's capacity.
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
      fiveHourRemainingPct: null,
      fiveHourResetAtMs: null,
      weeklyRemainingPct: null,
      weeklyResetAtMs: null,
      weeklyPaceDeltaPct: null,
      weeklyAbundanceRatio: null,
      abundanceScore: null,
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
      fiveHourRemainingPct: null,
      fiveHourResetAtMs: null,
      weeklyRemainingPct: null,
      weeklyResetAtMs: null,
      weeklyPaceDeltaPct: null,
      weeklyAbundanceRatio: null,
      abundanceScore: null,
    };
  }

  if (new Set(measurable.map(b => b.accountId).filter(Boolean)).size >= 2) {
    const [best] = rankQuotaAccounts(snapshot, { ...params, nowMs });
    const { accountId, homePath, planTier, ...evaluation } = best!;
    return evaluation;
  }

  return evaluateMeasurableBuckets({
    adapterId,
    quotaScope,
    measurable,
    warningThresholdPct,
    dangerThresholdPct,
    nowMs,
    updatedAt,
  });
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
