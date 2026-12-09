import {
  VERIFIED_RECIPES,
  resolveEffectiveRecipe,
} from '../../../src/plugins/agent-orchestrator/benchmarks';
import type {
  OrchestrationMode,
  OrchestrationRecipeId,
  ProviderAbundanceSummary,
  QuotaOptimalPlan,
  QuotaScopeKey,
} from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId } from '../../../src/shared/agentProtocol';
import type { AccountQuotaSnapshot } from '../../../src/shared/types';
import { evaluateQuotaScope } from './quotaSnapshot';

const HYSTERESIS_STICKINESS_BONUS = 6;
const DEFAULT_UNKNOWN_ABUNDANCE = 55;

export interface QuotaOptimalPlanInput {
  readonly mode: OrchestrationMode;
  readonly recipePreset?: OrchestrationRecipeId;
  readonly quotaAutoOptimize?: boolean;
  readonly installedAdapters: readonly AgentAdapterId[];
  readonly quotaSnapshots: ReadonlyMap<string, AccountQuotaSnapshot>;
  readonly isInCooldown?: (adapterId: AgentAdapterId, quotaScope: QuotaScopeKey) => boolean;
  readonly warningThresholdPct?: number;
  readonly dangerThresholdPct?: number;
  readonly previousRecipeId?: Exclude<OrchestrationRecipeId, 'auto'> | null;
  readonly nowMs?: number;
}

const CANONICAL_SCOPES: readonly {
  readonly adapterId: AgentAdapterId;
  readonly quotaScope: QuotaScopeKey;
  readonly shortName: string;
}[] = [
  { adapterId: 'agent-agy', quotaScope: 'gemini', shortName: '반중력' },
  { adapterId: 'agent-claude', quotaScope: 'claude', shortName: 'Claude' },
  { adapterId: 'agent-codex', quotaScope: 'codex', shortName: 'Codex' },
];

function isProviderHealthyForWorkers(p: ProviderAbundanceSummary): boolean {
  return (
    p.installed &&
    !p.inCooldown &&
    p.state !== 'depleted' &&
    p.state !== 'danger'
  );
}

function effectiveScore(p: ProviderAbundanceSummary): number {
  if (!p.installed || p.inCooldown || p.state === 'depleted') return 0;
  if (p.abundanceScore != null && Number.isFinite(p.abundanceScore)) {
    return p.abundanceScore;
  }
  return DEFAULT_UNKNOWN_ABUNDANCE;
}

function formatProviderHighlight(name: string, p: ProviderAbundanceSummary): string {
  if (p.inCooldown) return `${name} 쿨다운`;
  if (p.state === 'depleted') return `${name} 소진`;
  if (p.fiveHourRemainingPct != null && p.fiveHourRemainingPct <= 25) {
    return `${name} 5h ${100 - p.fiveHourRemainingPct}% 사용`;
  }
  if (p.weeklyAbundanceRatio != null && p.weeklyAbundanceRatio >= 1.5 && p.weeklyRemainingPct != null) {
    return `${name} 주간 ${p.weeklyRemainingPct}% 잔여(${p.weeklyAbundanceRatio.toFixed(1)}× 잉여)`;
  }
  if (p.weeklyPaceDeltaPct != null && p.weeklyPaceDeltaPct <= -15 && p.weeklyRemainingPct != null) {
    return `${name} 주간 ${100 - p.weeklyRemainingPct}% 과소비`;
  }
  if (p.weeklyRemainingPct != null) {
    return `${name} 주간 ${p.weeklyRemainingPct}% 잔여`;
  }
  if (p.fiveHourRemainingPct != null) {
    return `${name} 5h ${p.fiveHourRemainingPct}% 잔여`;
  }
  return `${name} 정상`;
}

function buildLeadRecommendation(
  agy: ProviderAbundanceSummary,
  claude: ProviderAbundanceSummary,
  codex: ProviderAbundanceSummary
): QuotaOptimalPlan['leadRecommendation'] {
  if (!agy.installed) return null;
  const agyScore = agy.abundanceScore;
  const agyStrained =
    agy.inCooldown ||
    agy.state === 'warning' ||
    agy.state === 'danger' ||
    agy.state === 'depleted' ||
    (agyScore != null && agyScore < 48);
  if (!agyStrained) return null;

  const claudeReady =
    isProviderHealthyForWorkers(claude) &&
    claude.state !== 'warning' &&
    effectiveScore(claude) >= 65;
  const codexReady =
    isProviderHealthyForWorkers(codex) &&
    codex.state !== 'warning' &&
    effectiveScore(codex) >= 65;

  if (claudeReady && (!codexReady || effectiveScore(claude) >= effectiveScore(codex))) {
    return {
      adapterId: 'agent-claude',
      reason: `${formatProviderHighlight('반중력', agy)} · ${formatProviderHighlight('Claude', claude)} → 새 채팅 리드로 Claude 추천`,
    };
  }
  if (codexReady) {
    return {
      adapterId: 'agent-codex',
      reason: `${formatProviderHighlight('반중력', agy)} · ${formatProviderHighlight('Codex', codex)} → 새 채팅 리드로 Codex 추천`,
    };
  }
  return null;
}

/**
 * Pure 3-provider quota cost-efficiency optimizer (Carbon-free).
 *
 * Evaluates live 5h + weekly pace/expiring-surplus headroom across Antigravity (Gemini),
 * Claude (Opus), and Codex (Astra) to pick the minimum-opportunity-cost / maximum-value
 * verified recipe automatically in `recipePreset === 'auto'` mode.
 */
export function computeQuotaOptimalPlan(input: QuotaOptimalPlanInput): QuotaOptimalPlan {
  const nowMs = input.nowMs ?? Date.now();
  const mode = input.mode;
  const recipePreset = input.recipePreset ?? 'auto';
  const autoOptimize = input.quotaAutoOptimize !== false;
  const installedSet = new Set<AgentAdapterId>(input.installedAdapters);

  const providers: ProviderAbundanceSummary[] = CANONICAL_SCOPES.map(
    ({ adapterId, quotaScope }) => {
      const installed = installedSet.has(adapterId);
      const inCooldown = Boolean(input.isInCooldown?.(adapterId, quotaScope));
      const qEval = evaluateQuotaScope({
        adapterId,
        quotaScope,
        snapshot: input.quotaSnapshots.get(adapterId),
        warningThresholdPct: input.warningThresholdPct,
        dangerThresholdPct: input.dangerThresholdPct,
        nowMs,
      });
      const abundanceScore =
        !installed || inCooldown || qEval.state === 'depleted'
          ? 0
          : qEval.abundanceScore ?? null;
      return Object.freeze({
        adapterId,
        quotaScope,
        installed,
        inCooldown,
        state: qEval.state,
        abundanceScore,
        fiveHourRemainingPct: qEval.fiveHourRemainingPct ?? null,
        weeklyRemainingPct: qEval.weeklyRemainingPct ?? null,
        weeklyPaceDeltaPct: qEval.weeklyPaceDeltaPct ?? null,
        weeklyAbundanceRatio: qEval.weeklyAbundanceRatio ?? null,
        maxUsedPct: qEval.maxUsedPct,
        updatedAt: qEval.updatedAt,
      });
    }
  );

  const agy = providers[0]!;
  const claude = providers[1]!;
  const codex = providers[2]!;
  const leadRecommendation = buildLeadRecommendation(agy, claude, codex);

  const staticResolved = resolveEffectiveRecipe({
    mode,
    recipePreset,
    installedAdapters: input.installedAdapters,
  });

  const defaultCoderOrder: readonly AgentAdapterId[] =
    staticResolved.id === 'performance_opus'
      ? ['agent-claude', 'agent-codex', 'agent-agy']
      : ['agent-codex', 'agent-claude', 'agent-agy'];
  const defaultReviewerOrder: readonly AgentAdapterId[] = [
    'agent-claude',
    'agent-codex',
    'agent-agy',
  ];

  // Solo, manually pinned recipes, or auto-optimization disabled: preserve static resolution.
  if (mode === 'solo' || recipePreset !== 'auto' || !autoOptimize) {
    return Object.freeze({
      mode,
      activeRecipeId: staticResolved.id,
      recipeTitle: staticResolved.title,
      leadLabel: staticResolved.leadLabel,
      workersLabel: staticResolved.workersLabel,
      fallbackChain: staticResolved.fallbackChain,
      dynamicApplied: false,
      reason:
        mode === 'solo'
          ? '단독 모드에서는 멀티모델 자동 조합을 비활성화합니다.'
          : recipePreset !== 'auto'
            ? `수동 고정 레시피(${staticResolved.title})를 유지합니다.`
            : '쿼타 자동 최적화가 꺼져 있어 기본 레시피를 유지합니다.',
      coderOrder: defaultCoderOrder,
      reviewerOrder: defaultReviewerOrder,
      leadRecommendation,
      providers: Object.freeze(providers),
      computedAtMs: nowMs,
    });
  }

  // If neither Claude nor Codex has any measured quota or cooldown yet, keep deterministic baseline.
  const hasWorkerTelemetry =
    claude.abundanceScore !== null ||
    codex.abundanceScore !== null ||
    claude.inCooldown ||
    codex.inCooldown;

  const hasBothWorkers = claude.installed && codex.installed;
  if (!hasBothWorkers || !hasWorkerTelemetry) {
    return Object.freeze({
      mode,
      activeRecipeId: staticResolved.id,
      recipeTitle: staticResolved.title,
      leadLabel: staticResolved.leadLabel,
      workersLabel: staticResolved.workersLabel,
      fallbackChain: staticResolved.fallbackChain,
      dynamicApplied: false,
      reason: !hasBothWorkers
        ? '설치된 CLI 조합 기준 최적 레시피를 사용합니다.'
        : '3사 쿼타 첫 측정 대기 중 — 파레토 기본 조합을 유지합니다.',
      coderOrder: defaultCoderOrder,
      reviewerOrder: defaultReviewerOrder,
      leadRecommendation,
      providers: Object.freeze(providers),
      computedAtMs: nowMs,
    });
  }

  const cScore = effectiveScore(claude);
  const xScore = effectiveScore(codex);
  const gScore = effectiveScore(agy);
  const claudeHealthy = isProviderHealthyForWorkers(claude);
  const codexHealthy = isProviderHealthyForWorkers(codex);
  const agyHealthy = isProviderHealthyForWorkers(agy);

  const byRecipeId = new Map(VERIFIED_RECIPES.map((r) => [r.id, r]));

  // Score the 3 Carbon-free worker recipes (or claude_astra when AGY is not installed).
  const astraRecipeId: Exclude<OrchestrationRecipeId, 'auto'> = agy.installed
    ? 'efficiency_astra'
    : 'claude_astra';

  const astraScore =
    xScore +
    (mode === 'efficiency' ? 14 : 2) -
    (!codexHealthy ? 60 : codex.state === 'warning' ? 18 : 0);

  const opusExpiringBoost =
    claudeHealthy &&
    (claude.weeklyAbundanceRatio ?? 0) >= 1.8 &&
    (claude.fiveHourRemainingPct ?? 100) >= 40
      ? 8
      : 0;

  const opusScore =
    cScore +
    (mode === 'performance' ? 14 : 6) +
    opusExpiringBoost -
    (!claudeHealthy ? 60 : claude.state === 'warning' ? 18 : 0);

  const threeWayBalanceBonus =
    mode === 'efficiency' &&
    claudeHealthy &&
    codexHealthy &&
    claude.state !== 'warning' &&
    codex.state !== 'warning' &&
    cScore >= 68 &&
    xScore >= 55 &&
    cScore - xScore >= 8 &&
    cScore - xScore < 22
      ? 9
      : 0;

  const threeWayScore =
    0.65 * ((cScore + xScore) / 2) +
    0.35 * Math.min(cScore, xScore) +
    (mode === 'performance' ? 18 : 7) +
    threeWayBalanceBonus -
    (!claudeHealthy || !codexHealthy
      ? 55
      : claude.state === 'warning' || codex.state === 'warning'
        ? 16
        : 0);

  type ScoredCandidate = {
    readonly id: Exclude<OrchestrationRecipeId, 'auto'>;
    score: number;
    readonly workersHealthy: boolean;
  };

  const scored: ScoredCandidate[] = [
    {
      id: astraRecipeId,
      score: astraScore,
      workersHealthy: codexHealthy && codex.state !== 'warning',
    },
    {
      id: 'performance_opus',
      score: opusScore,
      workersHealthy: claudeHealthy && claude.state !== 'warning',
    },
  ];
  if (agy.installed) {
    scored.push({
      id: 'performance_3way',
      score: threeWayScore,
      workersHealthy:
        claudeHealthy && codexHealthy && claude.state !== 'warning' && codex.state !== 'warning',
    });
  }

  // Anti-flapping hysteresis: if previous auto-selected recipe still has healthy workers,
  // require a clear score margin before switching.
  if (input.previousRecipeId) {
    const prev = scored.find((c) => c.id === input.previousRecipeId);
    if (prev && prev.workersHealthy) {
      prev.score += HYSTERESIS_STICKINESS_BONUS;
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const winnerId = scored[0]!.id;
  const winnerCard = byRecipeId.get(winnerId)!;

  const baselineId = staticResolved.id;
  const bothPrimaryWorkersDown = !claudeHealthy && !codexHealthy && agyHealthy;

  let coderOrder: AgentAdapterId[];
  let reviewerOrder: AgentAdapterId[];
  let parallelCoderMix: readonly [AgentAdapterId, AgentAdapterId] | undefined;

  if (bothPrimaryWorkersDown) {
    coderOrder = ['agent-agy', 'agent-claude', 'agent-codex'];
    reviewerOrder = ['agent-agy', 'agent-claude', 'agent-codex'];
  } else if (winnerId === 'performance_opus') {
    coderOrder = ['agent-claude', 'agent-codex', 'agent-agy'];
    reviewerOrder = ['agent-claude', 'agent-codex', 'agent-agy'];
  } else if (winnerId === 'performance_3way') {
    const claudeAhead = cScore >= xScore + 8 && claudeHealthy;
    coderOrder = claudeAhead
      ? ['agent-claude', 'agent-codex', 'agent-agy']
      : ['agent-codex', 'agent-claude', 'agent-agy'];
    reviewerOrder = claudeHealthy
      ? ['agent-claude', 'agent-codex', 'agent-agy']
      : ['agent-codex', 'agent-claude', 'agent-agy'];
    parallelCoderMix =
      cScore >= xScore
        ? ['agent-claude', 'agent-codex']
        : ['agent-codex', 'agent-claude'];
  } else {
    // efficiency_astra or claude_astra
    coderOrder = ['agent-codex', 'agent-claude', 'agent-agy'];
    reviewerOrder =
      claudeHealthy && claude.state !== 'warning'
        ? ['agent-claude', 'agent-codex', 'agent-agy']
        : ['agent-codex', 'agent-claude', 'agent-agy'];
  }

  // If AGY Gemini is strained while Claude/Codex is abundant, avoid falling back onto AGY before healthy peers.
  if (!agyHealthy && gScore < Math.min(cScore, xScore)) {
    coderOrder = [...coderOrder.filter((id) => id !== 'agent-agy'), 'agent-agy'];
    reviewerOrder = [...reviewerOrder.filter((id) => id !== 'agent-agy'), 'agent-agy'];
  }

  const dynamicApplied =
    winnerId !== baselineId ||
    bothPrimaryWorkersDown ||
    coderOrder[0] !== defaultCoderOrder[0] ||
    reviewerOrder[0] !== defaultReviewerOrder[0];

  let reason: string;
  if (bothPrimaryWorkersDown) {
    reason = `Claude·Codex 한도 압박 → 반중력 네온으로 임시 우회 (${formatProviderHighlight('반중력', agy)})`;
  } else if (winnerId === 'performance_opus') {
    reason = `${formatProviderHighlight('Claude', claude)} · ${formatProviderHighlight('Codex', codex)} → 오푸스 × 2 가성비 자동 배치 (${winnerCard.scoreLabel})`;
  } else if (winnerId === 'performance_3way') {
    reason =
      mode === 'efficiency'
        ? `${formatProviderHighlight('Claude', claude)} · ${formatProviderHighlight('Codex', codex)} → 오푸스 + 아스트라 교차 자동 승격 (${winnerCard.scoreLabel})`
        : `${formatProviderHighlight('Claude', claude)} · ${formatProviderHighlight('Codex', codex)} → 3사 교차 균형 유지 (${winnerCard.scoreLabel})`;
  } else {
    reason =
      mode === 'performance' && !claudeHealthy
        ? `${formatProviderHighlight('Claude', claude)} · ${formatProviderHighlight('Codex', codex)} → 아스트라 × 2 자동 우회 (${winnerCard.scoreLabel})`
        : `${formatProviderHighlight('Codex', codex)} · ${formatProviderHighlight('Claude', claude)} → ${winnerCard.title} 파레토 최적 (${winnerCard.scoreLabel} · ${winnerCard.speedLabel})`;
  }

  return Object.freeze({
    mode,
    activeRecipeId: winnerId,
    recipeTitle: winnerCard.title,
    leadLabel: winnerCard.leadLabel,
    workersLabel: winnerCard.workersLabel,
    fallbackChain: winnerCard.fallbackChain,
    dynamicApplied,
    reason,
    coderOrder: Object.freeze(coderOrder),
    reviewerOrder: Object.freeze(reviewerOrder),
    ...(parallelCoderMix ? { parallelCoderMix: Object.freeze(parallelCoderMix) } : {}),
    leadRecommendation,
    providers: Object.freeze(providers),
    computedAtMs: nowMs,
  });
}
