import type { AgentAdapterId } from '../../shared/agentProtocol';
import type { OrchestrationMode, OrchestrationRecipeId } from './types';

export interface OfficialBenchRow {
  readonly id: string;
  readonly rank: number;
  readonly label: string;
  readonly scopeTag: string;
  readonly consensusScore: number;
  readonly geminiScore: number;
  readonly geminiRank: number;
  readonly claudeScore: number;
  readonly claudeRank: number;
  readonly elapsedSec: number;
  readonly netTokensK: number;
  readonly badge?: string;
  readonly excludedFromAuto?: boolean;
  readonly recipeId?: Exclude<OrchestrationRecipeId, 'auto'>;
}

export interface VerifiedRecipeCard {
  readonly id: Exclude<OrchestrationRecipeId, 'auto'>;
  readonly badge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly leadLabel: string;
  readonly workersLabel: string;
  readonly scoreLabel: string;
  readonly speedLabel: string;
  readonly tokenLabel: string;
  readonly recommendedMode: Exclude<OrchestrationMode, 'solo'>;
  readonly requiredAdapters: readonly AgentAdapterId[];
  readonly fallbackChain: string;
}

export interface ResolvedActiveRecipe {
  readonly id: Exclude<OrchestrationRecipeId, 'auto'> | 'solo' | 'single_cli';
  readonly title: string;
  readonly leadLabel: string;
  readonly workersLabel: string;
  readonly fallbackChain: string;
  readonly matchedFromAuto: boolean;
  readonly warning?: string;
}

/**
 * 공식 14-Way 듀얼 블라인드 심판 벤치마크 요약 (2026-12-01 실측).
 * 사용자는 쿼타를 소모해 재측정할 필요 없이 검증된 합의 점수와 레시피를 바로 선택할 수 있습니다.
 */
export const OFFICIAL_14WAY_META = Object.freeze({
  measuredAt: '2026-12-01',
  armsCount: 14,
  spearmanRho: 0.82,
  judges: 'Gemini 4 Neon XHigh × Claude Opus 5.5 High (익명 A~N 블라인드)',
  taskSummary: '4개 리포지토리 교차 감사 + 실행 계획서(800~2,000자) 작성',
  carbonPolicyNote: '카본(Carbon)은 단가가 높아 자동 프리셋 및 자동 폴백에서 제외됩니다.',
});

export const OFFICIAL_14WAY_ROWS: readonly OfficialBenchRow[] = Object.freeze([
  {
    id: 'arm2',
    rank: 1,
    label: '네온 → 오푸스 × 2',
    scopeTag: '2사',
    consensusScore: 90.25,
    geminiScore: 92.0,
    geminiRank: 1,
    claudeScore: 88.5,
    claudeRank: 2,
    elapsedSec: 557,
    netTokensK: 139,
    badge: '성능 공동 1등',
    recipeId: 'performance_opus',
  },
  {
    id: 'arm9',
    rank: 1,
    label: '네온 → 오푸스 + 아스트라',
    scopeTag: '3사',
    consensusScore: 90.25,
    geminiScore: 91.5,
    geminiRank: 2,
    claudeScore: 89.0,
    claudeRank: 1,
    elapsedSec: 549,
    netTokensK: 141,
    badge: '성능 공동 1등 · 3사',
    recipeId: 'performance_3way',
  },
  {
    id: 'arm7',
    rank: 3,
    label: '네온 → 6.2 아스트라 × 2',
    scopeTag: '2사',
    consensusScore: 89.5,
    geminiScore: 91.0,
    geminiRank: 3,
    claudeScore: 88.0,
    claudeRank: 3,
    elapsedSec: 352,
    netTokensK: 123,
    badge: '효율 1등 · 파레토 왕',
    recipeId: 'efficiency_astra',
  },
  {
    id: 'arm10',
    rank: 4,
    label: '카본 → 페이블 + 아스트라',
    scopeTag: '3사',
    consensusScore: 88.75,
    geminiScore: 90.0,
    geminiRank: 4,
    claudeScore: 87.5,
    claudeRank: 4,
    elapsedSec: 601,
    netTokensK: 165,
    badge: '자동 제외(고가)',
    excludedFromAuto: true,
  },
  {
    id: 'arm13',
    rank: 5,
    label: '페이블 → 6.2 아스트라 × 2',
    scopeTag: 'AGY 없음',
    consensusScore: 86.0,
    geminiScore: 85.0,
    geminiRank: 6,
    claudeScore: 87.0,
    claudeRank: 5,
    elapsedSec: 291,
    netTokensK: 149,
    badge: '반중력 미설치 1등',
    recipeId: 'claude_astra',
  },
  {
    id: 'arm6',
    rank: 6,
    label: '네온 → 6.2 솔 × 2',
    scopeTag: '2사',
    consensusScore: 86.0,
    geminiScore: 86.0,
    geminiRank: 5,
    claudeScore: 86.0,
    claudeRank: 6,
    elapsedSec: 389,
    netTokensK: 134,
  },
  {
    id: 'arm1',
    rank: 8,
    label: '네온 → 네온 (내장 /swarm)',
    scopeTag: '단일사',
    consensusScore: 82.5,
    geminiScore: 84.0,
    geminiRank: 7,
    claudeScore: 81.0,
    claudeRank: 9,
    elapsedSec: 578,
    netTokensK: 205,
    badge: '토큰 과다',
  },
  {
    id: 'arm5',
    rank: 9,
    label: '네온 단일',
    scopeTag: '단독',
    consensusScore: 82.0,
    geminiScore: 83.5,
    geminiRank: 8,
    claudeScore: 80.5,
    claudeRank: 10,
    elapsedSec: 577,
    netTokensK: 93,
    badge: '단독 기준선',
  },
  {
    id: 'arm4',
    rank: 14,
    label: '오푸스 단일',
    scopeTag: '단독',
    consensusScore: 79.75,
    geminiScore: 79.5,
    geminiRank: 14,
    claudeScore: 80.0,
    claudeRank: 13,
    elapsedSec: 356,
    netTokensK: 61,
  },
]);

/**
 * 4-병렬 문샷(Moonshot) 실측 검증 결과 (CVRP-120 Train 5 + Holdout 5, 150ms 상한).
 */
export const MOONSHOT_MVP_SUMMARY = Object.freeze({
  benchmarkName: 'CVRP-120 결정론적 최적화 (Train 5 + 미공개 Holdout 5, 150ms 제한)',
  parallelSpeedup: '3.25×',
  parallelDetail: 'Fleet Wall 75.4초 vs 직렬 합계 245.0초 (4병렬 동시 겹침 52.3초)',
  moonshotResult: '미공개 Holdout 17,417 (-22.18%)로 정석 아스트라 3종(17,661~18,040) 전부 추월',
  opusAuditResult: '오푸스 1패스 감사에서 치명 버그 3건 적발 (Int16 오버플로·n<=1 크래시·중단 누락)',
  recommendedUsage:
    '알고리즘·성능·비용처럼 숫자로 채점 가능한 최적화/난제 돌파에만 채팅창의 [문샷] 토글을 켜세요. 일반 CRUD·초기 구축에는 OFF가 더 빠르고 안정적입니다.',
});

/**
 * 카본(Carbon)을 제외한 검증 우승 레시피 카드 4종.
 */
export const VERIFIED_RECIPES: readonly VerifiedRecipeCard[] = Object.freeze([
  {
    id: 'efficiency_astra',
    badge: '효율 1등 · 기본 추천',
    title: '네온 → 6.2 아스트라 × 2',
    subtitle: '양대 심판 만장일치 3위(89.50점)면서 최상위 중 가장 빠르고 토큰 효율이 최고입니다.',
    leadLabel: '반중력 (네온)',
    workersLabel: '6.2 아스트라 실측 · 현행 Codex 6.3 아스트라 × 2 라우팅',
    scoreLabel: '89.50점',
    speedLabel: '352초',
    tokenLabel: '123k',
    recommendedMode: 'efficiency',
    requiredAdapters: ['agent-agy', 'agent-codex'],
    fallbackChain: 'Codex 85%+ 도달 시 → Claude 오푸스 × 2 → 반중력 네온 자동 전환',
  },
  {
    id: 'performance_3way',
    badge: '성능 공동 1등 · 3사 교차',
    title: '네온 → 오푸스 + 아스트라',
    subtitle: 'Claude 심판 1위(89.0) · 합의 90.25점. 서로 다른 모델 계열의 시각을 교차 검증합니다.',
    leadLabel: '반중력 (네온)',
    workersLabel: '6.2 아스트라 실측 · 현행 Codex 6.3 아스트라 + Claude 오푸스 라우팅',
    scoreLabel: '90.25점',
    speedLabel: '549초',
    tokenLabel: '141k',
    recommendedMode: 'performance',
    requiredAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
    fallbackChain: 'Codex 소진 시 → 오푸스 × 2 / Claude 소진 시 → 아스트라 × 2 자동 전환',
  },
  {
    id: 'performance_opus',
    badge: '성능 공동 1등 · 2사',
    title: '네온 → 오푸스 × 2',
    subtitle: 'Gemini 심판 1위(92.0) · 합의 90.25점. 아키텍처·보안·심층 리뷰에 가장 강합니다.',
    leadLabel: '반중력 (네온)',
    workersLabel: 'Claude 오푸스 × 2',
    scoreLabel: '90.25점',
    speedLabel: '557초',
    tokenLabel: '139k',
    recommendedMode: 'performance',
    requiredAdapters: ['agent-agy', 'agent-claude'],
    fallbackChain: 'Claude 85%+ 도달 시 → Codex 아스트라 × 2 → 반중력 네온 자동 전환',
  },
  {
    id: 'claude_astra',
    badge: '반중력 미설치 시 1등',
    title: '페이블 → 6.2 아스트라 × 2',
    subtitle: '반중력(agy) 없이 Claude + Codex만으로 가장 빠른 응답(291초)과 86.00점을 기록합니다.',
    leadLabel: 'Claude (페이블)',
    workersLabel: '6.2 아스트라 실측 · 현행 Codex 6.3 아스트라 × 2 라우팅',
    scoreLabel: '86.00점',
    speedLabel: '291초',
    tokenLabel: '149k',
    recommendedMode: 'efficiency',
    requiredAdapters: ['agent-claude', 'agent-codex'],
    fallbackChain: 'Codex 85%+ 도달 시 → Claude 오푸스 × 2 자동 전환',
  },
]);

export const ORCHESTRATION_MODE_META: Readonly<
  Record<
    OrchestrationMode,
    { label: string; shortDesc: string; tooltip: string }
  >
> = Object.freeze({
  solo: {
    label: '단독',
    shortDesc: '현재 모델 단독 실행 (MCP 위임 꺼짐)',
    tooltip: '단독 모드 — 멀티모델 위임 없이 현재 선택한 모델 하나로 빠르게 실행합니다.',
  },
  efficiency: {
    label: '효율',
    shortDesc: '파레토 즉시 응답 + 3사 쿼타 가성비 자동 조합',
    tooltip:
      '효율 모드 (기본) — 단순 질문은 고추론 없이 바로 응답하고, 복합 작업은 20분 하트비트 3사 쿼타 기준으로 남는 쿼타(예: 오푸스 잉여)를 자동 활용해 최적 가성비 조합으로 실행합니다.',
  },
  performance: {
    label: '성능',
    shortDesc: '네온 → 오푸스 + 아스트라 (합의 1등 · 자동 우회)',
    tooltip:
      '성능 모드 — 단순 질문은 바로 응답하고, 복합 작업은 3사 교차검증(90.25점)으로 실행합니다. 쿼타 여유·소진에 따라 오푸스×2 / 아스트라×2로 자동 전환됩니다.',
  },
});

export type BenchSortKey = 'consensus' | 'gemini' | 'claude' | 'speed' | 'tokens';
export type BenchFilterKey = 'all' | 'recipes' | 'solo';

export function filterOfficial14WayRows(
  rows: readonly OfficialBenchRow[],
  filter: BenchFilterKey
): OfficialBenchRow[] {
  if (filter === 'recipes') {
    return rows.filter((r) => Boolean(r.recipeId));
  }
  if (filter === 'solo') {
    return rows.filter((r) => r.scopeTag === '단독' || r.scopeTag === '단일사');
  }
  return [...rows];
}

export function sortOfficial14WayRows(
  rows: readonly OfficialBenchRow[],
  sortBy: BenchSortKey
): OfficialBenchRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    if (sortBy === 'gemini') {
      return b.geminiScore - a.geminiScore || a.elapsedSec - b.elapsedSec;
    }
    if (sortBy === 'claude') {
      return b.claudeScore - a.claudeScore || a.elapsedSec - b.elapsedSec;
    }
    if (sortBy === 'speed') {
      return a.elapsedSec - b.elapsedSec || b.consensusScore - a.consensusScore;
    }
    if (sortBy === 'tokens') {
      return a.netTokensK - b.netTokensK || b.consensusScore - a.consensusScore;
    }
    return a.rank - b.rank || b.consensusScore - a.consensusScore || a.elapsedSec - b.elapsedSec;
  });
  return copy;
}

/**
 * 품질(consensusScore 최대화) × 속도(elapsedSec 최소화) 기준 비지배(Pareto-optimal) 조합 ID를
 * 소요 시간 오름차순으로 반환합니다. 카본(자동 제외)은 실전 추천 프론티어 계산에서 제외합니다.
 */
export function computeParetoFrontierIds(rows: readonly OfficialBenchRow[]): string[] {
  const eligible = rows
    .filter((r) => !r.excludedFromAuto)
    .slice()
    .sort((a, b) => a.elapsedSec - b.elapsedSec || b.consensusScore - a.consensusScore);

  const frontier: OfficialBenchRow[] = [];
  let bestScore = -Infinity;
  for (const row of eligible) {
    if (row.consensusScore > bestScore) {
      frontier.push(row);
      bestScore = row.consensusScore;
    }
  }
  return frontier.map((r) => r.id);
}

/**
 * 사용자의 현재 협업 모드, 레시피 선택, 설치된 CLI 조합으로 실제 적용될 카본 제외 레시피를 결정합니다.
 */
export function resolveEffectiveRecipe(params: {
  mode: OrchestrationMode;
  recipePreset?: OrchestrationRecipeId;
  installedAdapters: readonly AgentAdapterId[];
}): ResolvedActiveRecipe {
  const { mode, recipePreset = 'auto', installedAdapters } = params;
  if (mode === 'solo') {
    return {
      id: 'solo',
      title: '단독 실행 (협업 꺼짐)',
      leadLabel: '현재 채팅창 모델',
      workersLabel: '없음 (MCP 미주입)',
      fallbackChain: '단독 실행 — 외부 워커 위임 없음',
      matchedFromAuto: true,
    };
  }

  const installed = new Set(installedAdapters);
  const hasAll = (req: readonly AgentAdapterId[]) => req.every((id) => installed.has(id));
  const byId = new Map(VERIFIED_RECIPES.map((r) => [r.id, r]));

  if (recipePreset !== 'auto') {
    const chosen = byId.get(recipePreset);
    if (chosen && hasAll(chosen.requiredAdapters)) {
      return {
        id: chosen.id,
        title: chosen.title,
        leadLabel: chosen.leadLabel,
        workersLabel: chosen.workersLabel,
        fallbackChain: chosen.fallbackChain,
        matchedFromAuto: false,
      };
    }
  }

  const order: readonly Exclude<OrchestrationRecipeId, 'auto'>[] =
    mode === 'performance'
      ? ['performance_3way', 'performance_opus', 'efficiency_astra', 'claude_astra']
      : ['efficiency_astra', 'claude_astra', 'performance_opus', 'performance_3way'];

  for (const candidateId of order) {
    const card = byId.get(candidateId);
    if (card && hasAll(card.requiredAdapters)) {
      const fallbackNote =
        recipePreset !== 'auto'
          ? '선택한 레시피에 필요한 CLI가 미연결 상태라 현재 설치된 CLI 기준 최적 레시피로 자동 매칭되었습니다.'
          : undefined;
      return {
        id: card.id,
        title: card.title,
        leadLabel: card.leadLabel,
        workersLabel: card.workersLabel,
        fallbackChain: card.fallbackChain,
        matchedFromAuto: true,
        ...(fallbackNote ? { warning: fallbackNote } : {}),
      };
    }
  }

  const names = [...installed].map(id => {
    switch (id) {
      case 'agent-agy': return '반중력 (네온)';
      case 'agent-claude': return 'Claude (오푸스/페이블)';
      case 'agent-codex': return 'Codex (6.3 아스트라)';
      case 'agent-pi': return 'Pi (GPT-6.3 Astra)';
      default: return id;
    }
  });
  if (names.length > 1) {
    return {
      id: 'single_cli', // No matching verified recipe.
      title: names.join(' + ') + ' 연결',
      leadLabel: '자동 선택',
      workersLabel: names.join(', '),
      fallbackChain: '일치하는 검증 레시피가 없어 연결된 CLI 기준으로 자동 라우팅합니다.',
      matchedFromAuto: true,
    };
  }
  if (names.length === 1) {
    const name = names[0];
    return {
      id: 'single_cli',
      title: `${name} 단독 연결`,
      leadLabel: name,
      workersLabel: `${name} 내부 폴백`,
      fallbackChain: '타사 CLI를 1개 이상 추가 로그인하면 교차 모델 협업·자동 폴백이 즉시 활성화됩니다.',
      matchedFromAuto: true,
      warning: '현재 1개 CLI만 연결되어 있어 타사 쿼타 자동 우회가 제한됩니다.',
    };
  }

  return {
    id: 'single_cli',
    title: '연결된 CLI 없음',
    leadLabel: '미연결',
    workersLabel: '미연결',
    fallbackChain: '반중력(agy), Claude Code, Codex CLI, Pi 중 최소 2개를 로그인하면 멀티협업이 활성화됩니다.',
    matchedFromAuto: true,
    warning: '로그인된 CLI를 찾지 못했습니다. [내 CLI 연결 확인]을 눌러 상태를 점검하세요.',
  };
}
