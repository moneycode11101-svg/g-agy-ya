import React, { useState } from 'react';
import {
  ArrowUpRight,
  Award,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FlaskConical,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import { SchemaSettingsForm } from '../../kernel/client';
import type { AgentAdapterId } from '../../shared/agentProtocol';
import {
  MOONSHOT_MVP_SUMMARY,
  OFFICIAL_14WAY_META,
  OFFICIAL_14WAY_ROWS,
  VERIFIED_RECIPES,
  resolveEffectiveRecipe,
} from './benchmarks';
import { ADVANCED_ORCHESTRATOR_SCHEMA, CORE_ORCHESTRATOR_SCHEMA } from './manifest';
import type {
  OrchestrationMode,
  OrchestrationRecipeId,
  OrchestratorCliCheckResult,
  OrchestratorPluginConfig,
  OrchestratorStatusSnapshot,
  QuotaHealthState,
} from './types';

export interface OrchestratorSettingsPanelProps {
  readonly cfg: OrchestratorPluginConfig;
  readonly snapshot: OrchestratorStatusSnapshot | null;
  readonly cliCheck: OrchestratorCliCheckResult | null;
  readonly checkingCli: boolean;
  readonly runningHeartbeat?: boolean;
  readonly loading: boolean;
  readonly resettingBrake: boolean;
  readonly clearingCooldownKey: string | null;
  readonly onPatchConfig: (patch: Partial<OrchestratorPluginConfig>) => void;
  readonly divergentChatCount?: number;
  readonly onApplyModeToAllChats?: () => void;
  readonly onCheckCli: () => void;
  readonly onRunQuotaHeartbeat?: () => void;
  readonly onRefreshStatus: () => void;
  readonly onClearCooldown: () => void;
  readonly onResetBrake: () => void;
  readonly onOpenStandalonePage?: () => void;
}

const CLI_DISPLAY_ORDER: readonly {
  readonly id: AgentAdapterId;
  readonly name: string;
  readonly color: string;
  readonly roleHint: string;
}[] = [
  { id: 'agent-agy', name: '반중력 (agy)', color: '#3b82f6', roleHint: '지휘 · 네온' },
  { id: 'agent-claude', name: 'Claude Code', color: '#d97706', roleHint: '오푸스 · 페이블' },
  { id: 'agent-codex', name: 'Codex CLI', color: '#10b981', roleHint: '6.3 아스트라' },
  { id: 'agent-pi', name: 'Pi', color: '#ea9162', roleHint: 'Pi Harness' },
];

const QUOTA_BADGE_META: Record<QuotaHealthState, { label: string; color: string }> = {
  healthy: { label: '여유', color: 'var(--ok)' },
  warning: { label: '주의', color: 'var(--warn)' },
  danger: { label: '위험', color: 'var(--danger)' },
  depleted: { label: '소진', color: 'var(--danger)' },
  unknown: { label: '확인 전', color: 'var(--muted)' },
};

export const OrchestratorSettingsPanel: React.FC<OrchestratorSettingsPanelProps> = ({
  cfg,
  snapshot,
  cliCheck,
  checkingCli,
  runningHeartbeat = false,
  loading,
  resettingBrake,
  clearingCooldownKey,
  onPatchConfig,
  divergentChatCount = 0,
  onApplyModeToAllChats,
  onCheckCli,
  onRunQuotaHeartbeat,
  onRefreshStatus,
  onClearCooldown,
  onResetBrake,
  onOpenStandalonePage,
}) => {
  const [benchTab, setBenchTab] = useState<'14way' | 'moonshot'>('14way');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const mode: OrchestrationMode =
    cfg.orchestrationMode === 'solo' ||
    cfg.orchestrationMode === 'efficiency' ||
    cfg.orchestrationMode === 'performance'
      ? cfg.orchestrationMode
      : 'efficiency';
  const recipePreset: OrchestrationRecipeId =
    cfg.recipePreset === 'efficiency_astra' ||
    cfg.recipePreset === 'performance_3way' ||
    cfg.recipePreset === 'performance_opus' ||
    cfg.recipePreset === 'claude_astra'
      ? cfg.recipePreset
      : 'auto';
  const moonshotBoost = Boolean(cfg.moonshotBoost);

  const installedIds: readonly AgentAdapterId[] =
    cliCheck?.installedIds ?? snapshot?.installedAdapters ?? ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'];
  const installedSet = new Set(installedIds);

  const resolved = resolveEffectiveRecipe({
    mode,
    recipePreset,
    installedAdapters: installedIds,
  });

  const liveOptimalPlan =
    mode !== 'solo' && recipePreset === 'auto'
      ? (snapshot?.optimalPlansByMode?.[mode] ??
        (snapshot?.optimalPlan?.mode === mode ? snapshot.optimalPlan : null))
      : null;
  const effectiveRecipeId = liveOptimalPlan?.activeRecipeId ?? resolved.id;
  const effectiveRecipeTitle = liveOptimalPlan?.recipeTitle ?? resolved.title;
  const effectiveFallbackChain = liveOptimalPlan?.fallbackChain ?? resolved.fallbackChain;
  const quotaHeartbeat = snapshot?.quotaHeartbeat;

  const cliStatusById = new Map(cliCheck?.adapters.map((a) => [a.adapterId, a]) ?? []);

  const handleCoreSchemaChange = (patch: Record<string, unknown>) => {
    const nextPatch: Partial<OrchestratorPluginConfig> = {
      ...(patch as Partial<OrchestratorPluginConfig>),
    };
    // When user switches mode from segmented control, return recipePreset to 'auto' so mode matches naturally.
    if (patch.orchestrationMode !== undefined) {
      nextPatch.recipePreset = 'auto';
    }
    onPatchConfig(nextPatch);
  };

  return (
    <div className="space-y-5">
      {/* 0. 단독 페이지 바로가기 배너 */}
      {onOpenStandalonePage && (
        <div
          className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap"
          style={{
            background: 'color-mix(in srgb, var(--accent) 6%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border))',
          }}
        >
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold" style={{ color: 'var(--fg)' }}>
              멀티모델 협업 단독 페이지에서 넓게 보기
            </div>
            <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
              14-Way 순위표·2D 파레토 맵·실시간 위임 워커·역할별 라우팅 프리뷰를 전체 화면으로 제어합니다 (⌘⇧O).
            </div>
          </div>
          <button
            type="button"
            data-orchestrator-open-standalone="true"
            onClick={onOpenStandalonePage}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-[11.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 shrink-0"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            <span>단독 페이지 열기</span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      )}

      {/* 1. 핵심 기본 설정 (3개 항목 + 문샷 보조 토글) */}
      <div className="space-y-2.5">
        {divergentChatCount > 0 && onApplyModeToAllChats && (
          <div
            className="rounded-xl border px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap text-[11.5px]"
            style={{
              background: 'color-mix(in srgb, var(--accent) 6%, var(--surface))',
              borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border))',
              color: 'var(--fg-soft)',
            }}
          >
            <span>현재 개별 모드가 지정된 열린 채팅 탭이 {divergentChatCount}개 있습니다.</span>
            <button
              type="button"
              data-orchestrator-apply-all="true"
              onClick={onApplyModeToAllChats}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer shrink-0 transition-opacity hover:opacity-90"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              열린 채팅 모두에 적용
            </button>
          </div>
        )}
        <SchemaSettingsForm
          schema={CORE_ORCHESTRATOR_SCHEMA}
          values={{ ...cfg, newTaskPromptMode: cfg.newTaskPromptMode ?? 'ask', peerMessagePolicy: cfg.peerMessagePolicy ?? 'hold' }}
          onChange={handleCoreSchemaChange}
        />

        {/* 문샷 별동대 토글 */}
        <div
          className="rounded-xl border px-4 py-3 flex items-center justify-between gap-3"
          style={{
            background: moonshotBoost
              ? 'color-mix(in srgb, var(--warn) 6%, var(--card))'
              : 'var(--card)',
            borderColor: moonshotBoost
              ? 'color-mix(in srgb, var(--warn) 35%, var(--border))'
              : 'var(--border)',
          }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[13px] font-medium" style={{ color: 'var(--fg)' }}>
              <Sparkles size={13} style={{ color: moonshotBoost ? 'var(--warn)' : 'var(--muted)' }} />
              <span>+ 문샷 별동대 (최적화·난제 돌파)</span>
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full font-medium"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                일상 개발 OFF 권장
              </span>
            </div>
            <div className="text-[11.5px] mt-0.5 leading-relaxed" style={{ color: 'var(--muted)' }}>
              켜두면 정석 워커 외에 파격적 가설을 시도하는 문샷 워커 1개를 병렬 투입하고, 최종 오푸스 버그 감사를 권장합니다.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={moonshotBoost}
            disabled={mode === 'solo'}
            onClick={() => onPatchConfig({ moonshotBoost: !moonshotBoost })}
            className="relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              background:
                moonshotBoost && mode !== 'solo'
                  ? 'var(--warn)'
                  : 'color-mix(in srgb, var(--fg) 18%, transparent)',
            }}
            title={mode === 'solo' ? '단독 모드에서는 문샷을 사용할 수 없습니다' : '문샷 별동대 토글'}
          >
            <span
              className="inline-block h-[16px] w-[16px] rounded-full bg-white shadow transition-transform"
              style={{ transform: moonshotBoost && mode !== 'solo' ? 'translateX(19px)' : 'translateX(3px)' }}
            />
          </button>
        </div>
      </div>

      {/* 2. 내 CLI 연결 확인 & 현재 자동 매칭 레시피 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--muted)' }}>
            <Cpu size={13} />
            <span>내 CLI 연결 상태 · 20분 쿼타 하트비트</span>
          </div>
          <div className="flex items-center gap-1.5">
            {onRunQuotaHeartbeat && (
              <button
                type="button"
                disabled={runningHeartbeat || Boolean(quotaHeartbeat?.running)}
                onClick={onRunQuotaHeartbeat}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] disabled:opacity-60"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--fg)',
                }}
                title="LLM 토큰을 쓰지 않고 3사 잔여 쿼타를 측정해 최적 가성비 조합을 갱신합니다"
              >
                <RefreshCw
                  size={11}
                  className={runningHeartbeat || quotaHeartbeat?.running ? 'animate-spin' : ''}
                />
                <span>{runningHeartbeat || quotaHeartbeat?.running ? '측정 중...' : '3사 쿼타 측정'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={checkingCli}
              onClick={onCheckCli}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] disabled:opacity-60"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                color: 'var(--fg)',
              }}
              title="LLM 토큰을 소모하지 않고 설치·쿼타·연결 상태만 10초 내로 점검합니다"
            >
              <RefreshCw size={11} className={checkingCli ? 'animate-spin' : ''} />
              <span>{checkingCli ? '연결 확인 중...' : '내 CLI 연결 확인'}</span>
            </button>
          </div>
        </div>

        <div
          className="rounded-xl border p-3.5 space-y-3"
          style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
        >
          {/* 3사 CLI 연결 카드 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {CLI_DISPLAY_ORDER.map((item) => {
              const probe = cliStatusById.get(item.id);
              const isInstalled = probe ? probe.installed : installedSet.has(item.id);
              const quotaRow = snapshot?.quotaStates.find(
                (q) =>
                  q.adapterId === item.id &&
                  (item.id !== 'agent-agy' || q.quotaScope === 'gemini')
              );
              const qState: QuotaHealthState =
                probe?.quotaState ??
                quotaRow?.state ??
                'unknown';
              const maxPct =
                probe?.maxUsedPct ??
                quotaRow?.maxUsedPct ??
                null;
              const qMeta = QUOTA_BADGE_META[qState] || QUOTA_BADGE_META.unknown;

              return (
                <div
                  key={item.id}
                  className="rounded-lg border px-2.5 py-2 space-y-1"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium truncate">
                      <ProviderIcon adapterId={item.id} size={13} tone="brand" />
                      <span className="truncate">{item.name}</span>
                    </span>
                    {isInstalled ? (
                      <CheckCircle2 size={13} style={{ color: 'var(--ok)' }} className="shrink-0" />
                    ) : (
                      <XCircle size={13} style={{ color: 'var(--muted)' }} className="shrink-0" />
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-1 text-[10.5px]" style={{ color: 'var(--muted)' }}>
                    <span className="truncate">
                      {isInstalled ? (probe?.cliVersion ? `v${probe.cliVersion}` : item.roleHint) : '미설치'}
                    </span>
                    {isInstalled && (
                      <span className="num font-medium shrink-0" style={{ color: qMeta.color }}>
                        {probe?.inCooldown
                          ? '쿨다운'
                          : maxPct != null
                            ? `${Math.round(maxPct)}% · ${qMeta.label}`
                            : qMeta.label}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 현재 적용 조합 요약 */}
          <div
            className="rounded-lg border px-3 py-2.5 space-y-1.5 text-[11.5px]"
            style={{
              background: liveOptimalPlan?.dynamicApplied
                ? 'color-mix(in srgb, var(--accent) 5%, var(--surface))'
                : 'var(--surface)',
              borderColor: liveOptimalPlan?.dynamicApplied
                ? 'color-mix(in srgb, var(--accent) 28%, var(--border))'
                : 'var(--border)',
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded-md" style={{ background: 'var(--card)', color: 'var(--accent)' }}>
                  {liveOptimalPlan?.dynamicApplied ? '가성비 자동 조합' : '현재 적용 조합'}
                </span>
                <span className="font-semibold truncate" style={{ color: 'var(--fg)' }}>
                  {effectiveRecipeTitle}
                </span>
              </div>
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full font-medium shrink-0"
                style={{ background: 'var(--card)', color: 'var(--muted)' }}
              >
                카본 자동 제외
              </span>
            </div>
            {liveOptimalPlan?.reason && (
              <div className="text-[11px] leading-relaxed font-medium" style={{ color: 'var(--fg)' }}>
                {liveOptimalPlan.reason}
              </div>
            )}
            <div className="text-[11px] leading-relaxed" style={{ color: 'var(--fg-soft)' }}>
              <span style={{ color: 'var(--muted)' }}>자동 우회: </span>
              <span>{effectiveFallbackChain}</span>
            </div>
            {liveOptimalPlan?.leadRecommendation && (
              <div className="text-[11px]" style={{ color: 'var(--warn)' }}>
                {liveOptimalPlan.leadRecommendation.reason}
              </div>
            )}
            {resolved.warning && (
              <div className="text-[11px]" style={{ color: 'var(--warn)' }}>
                {resolved.warning}
              </div>
            )}
            {(cliCheck || quotaHeartbeat) && (
              <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                {quotaHeartbeat?.enabled
                  ? `경량 하트비트 ${Math.round(quotaHeartbeat.intervalMs / 60_000)}분 주기 · 토큰 소모 없음`
                  : '자동 하트비트 꺼짐'}
                {cliCheck ? ` · CLI 점검 ${(cliCheck.durationMs / 1000).toFixed(1)}초` : ''}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 3. 검증된 우승 레시피 카드 4종 (카본 제외) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--muted)' }}>
            <Award size={13} />
            <span>검증된 우승 레시피 (카본 제외 · 클릭해 바로 적용)</span>
          </div>
          {recipePreset !== 'auto' && (
            <button
              type="button"
              onClick={() => onPatchConfig({ recipePreset: 'auto' })}
              className="text-[11px] px-2 py-0.5 rounded-md cursor-pointer hover:bg-[var(--surface)]"
              style={{ color: 'var(--accent)' }}
            >
              자동 추천으로 복원
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {VERIFIED_RECIPES.map((card) => {
            const available = card.requiredAdapters.every((id) => installedSet.has(id));
            const isActive =
              mode !== 'solo' &&
              (recipePreset === card.id || (recipePreset === 'auto' && effectiveRecipeId === card.id));

            return (
              <button
                key={card.id}
                type="button"
                onClick={() =>
                  onPatchConfig({
                    enabled: true,
                    orchestrationMode: card.recommendedMode,
                    recipePreset: card.id,
                  })
                }
                className="text-left rounded-xl border p-3 space-y-1.5 cursor-pointer transition-all hover:bg-[var(--surface)]"
                style={{
                  background: isActive
                    ? 'color-mix(in srgb, var(--accent) 6%, var(--card))'
                    : 'var(--card)',
                  borderColor: isActive ? 'var(--accent)' : 'var(--border)',
                  opacity: available ? 1 : 0.72,
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md"
                    style={{
                      background: isActive
                        ? 'color-mix(in srgb, var(--accent) 16%, var(--surface))'
                        : 'var(--surface)',
                      color: isActive ? 'var(--accent)' : 'var(--fg-soft)',
                    }}
                  >
                    {card.badge}
                  </span>
                  <span
                    className="text-[10px] font-medium"
                    style={{ color: isActive ? 'var(--accent)' : available ? 'var(--ok)' : 'var(--muted)' }}
                  >
                    {isActive ? '적용 중' : available ? '사용 가능' : 'CLI 추가 필요'}
                  </span>
                </div>

                <div className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
                  {card.title}
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                  {card.subtitle}
                </div>

                <div className="pt-1 flex items-center gap-2 flex-wrap text-[10.5px] font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-[var(--surface)]" style={{ color: 'var(--fg)' }}>
                    {card.scoreLabel}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--surface)]" style={{ color: 'var(--fg-soft)' }}>
                    {card.speedLabel}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-[var(--surface)]" style={{ color: 'var(--fg-soft)' }}>
                    순 {card.tokenLabel}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 4. 공식 내장 벤치마크 스코어카드 (쿼타 소모 없음) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap px-0.5">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--muted)' }}>
            <FlaskConical size={13} />
            <span>공식 검증 벤치 스코어카드 (내장 데이터)</span>
          </div>
          <div
            className="inline-flex items-center rounded-full p-0.5 border text-[11px]"
            style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
          >
            <button
              type="button"
              onClick={() => setBenchTab('14way')}
              className="px-2.5 py-0.5 rounded-full cursor-pointer transition-colors"
              style={{
                background: benchTab === '14way' ? 'var(--card)' : 'transparent',
                color: benchTab === '14way' ? 'var(--fg)' : 'var(--muted)',
                fontWeight: benchTab === '14way' ? 600 : 400,
              }}
            >
              14-Way 듀얼 심판 (ρ={OFFICIAL_14WAY_META.spearmanRho})
            </button>
            <button
              type="button"
              onClick={() => setBenchTab('moonshot')}
              className="px-2.5 py-0.5 rounded-full cursor-pointer transition-colors"
              style={{
                background: benchTab === 'moonshot' ? 'var(--card)' : 'transparent',
                color: benchTab === 'moonshot' ? 'var(--fg)' : 'var(--muted)',
                fontWeight: benchTab === 'moonshot' ? 600 : 400,
              }}
            >
              문샷 4병렬 실측 ({MOONSHOT_MVP_SUMMARY.parallelSpeedup})
            </button>
          </div>
        </div>

        <div
          className="rounded-xl border overflow-hidden"
          style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
        >
          {benchTab === '14way' ? (
            <div className="p-3.5 space-y-2.5">
              <div className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                {OFFICIAL_14WAY_META.measuredAt} 실측 · 심판: {OFFICIAL_14WAY_META.judges}.{' '}
                {OFFICIAL_14WAY_META.carbonPolicyNote}
              </div>

              <div className="space-y-1.5">
                {OFFICIAL_14WAY_ROWS.map((row) => {
                  const pct = Math.max(8, Math.min(100, Math.round(((row.consensusScore - 76) / 16) * 100)));
                  const isTop3 = row.rank <= 3;
                  return (
                    <div
                      key={row.id}
                      className="rounded-lg border px-2.5 py-2 space-y-1"
                      style={{
                        background: row.excludedFromAuto ? 'var(--surface)' : 'var(--bg)',
                        borderColor: 'var(--border)',
                        opacity: row.excludedFromAuto ? 0.68 : 1,
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11.5px]">
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <span
                            className="font-mono text-[10.5px] font-semibold w-5 shrink-0"
                            style={{ color: isTop3 ? 'var(--accent)' : 'var(--muted)' }}
                          >
                            #{row.rank}
                          </span>
                          <span className="font-medium truncate" style={{ color: 'var(--fg)' }}>
                            {row.label}
                          </span>
                          {row.badge && (
                            <span
                              className="text-[10px] px-1.5 py-[1px] rounded-md shrink-0"
                              style={{
                                background: row.excludedFromAuto
                                  ? 'var(--card)'
                                  : isTop3
                                    ? 'color-mix(in srgb, var(--accent) 12%, var(--surface))'
                                    : 'var(--surface)',
                                color: row.excludedFromAuto
                                  ? 'var(--muted)'
                                  : isTop3
                                    ? 'var(--accent)'
                                    : 'var(--fg-soft)',
                              }}
                            >
                              {row.badge}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2.5 text-[11px] font-mono shrink-0">
                          <span className="font-semibold" style={{ color: isTop3 ? 'var(--fg)' : 'var(--fg-soft)' }}>
                            {row.consensusScore.toFixed(2)}
                          </span>
                          <span style={{ color: 'var(--muted)' }}>{row.elapsedSec}초</span>
                          <span style={{ color: 'var(--muted)' }}>{row.netTokensK}k</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface)' }}>
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${pct}%`,
                              background: row.excludedFromAuto
                                ? 'var(--muted)'
                                : isTop3
                                  ? 'var(--accent)'
                                  : 'color-mix(in srgb, var(--fg) 35%, transparent)',
                            }}
                          />
                        </div>
                        <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                          Gem {row.geminiScore.toFixed(1)} · Cld {row.claudeScore.toFixed(1)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="p-3.5 space-y-3">
              <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                {MOONSHOT_MVP_SUMMARY.benchmarkName}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="rounded-lg border p-2.5 space-y-0.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                  <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>4병렬 실제 가속</div>
                  <div className="text-[16px] font-semibold font-mono" style={{ color: 'var(--accent)' }}>
                    {MOONSHOT_MVP_SUMMARY.parallelSpeedup}
                  </div>
                  <div className="text-[10.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                    {MOONSHOT_MVP_SUMMARY.parallelDetail}
                  </div>
                </div>
                <div className="rounded-lg border p-2.5 space-y-0.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                  <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>문샷 별동대 성과</div>
                  <div className="text-[16px] font-semibold font-mono" style={{ color: 'var(--ok)' }}>
                    -22.18%
                  </div>
                  <div className="text-[10.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                    {MOONSHOT_MVP_SUMMARY.moonshotResult}
                  </div>
                </div>
                <div className="rounded-lg border p-2.5 space-y-0.5" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                  <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>오푸스 1패스 감사</div>
                  <div className="text-[16px] font-semibold font-mono" style={{ color: 'var(--warn)' }}>
                    버그 3건
                  </div>
                  <div className="text-[10.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                    {MOONSHOT_MVP_SUMMARY.opusAuditResult}
                  </div>
                </div>
              </div>
              <div
                className="rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
              >
                {MOONSHOT_MVP_SUMMARY.recommendedUsage}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 5. 고급 설정 (접힘 기본 — 13개 세부 제어 + 실시간 런타임 상태) */}
      <div
        className="rounded-xl border overflow-hidden"
        style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
      >
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          data-orchestrator-advanced-toggle="true"
          className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--surface)] transition-colors"
        >
          <div className="flex items-center gap-2 min-w-0">
            {advancedOpen ? (
              <ChevronDown size={14} style={{ color: 'var(--muted)' }} />
            ) : (
              <ChevronRight size={14} style={{ color: 'var(--muted)' }} />
            )}
            <Wrench size={13} style={{ color: 'var(--muted)' }} />
            <span className="text-[12.5px] font-semibold" style={{ color: 'var(--fg)' }}>
              고급 설정
            </span>
            <span className="text-[11px] truncate" style={{ color: 'var(--muted)' }}>
              동시성 슬롯 · 임계치 · 역할별 수동 어댑터 · 런타임 상태 ({ADVANCED_ORCHESTRATOR_SCHEMA.length}개 항목)
            </span>
          </div>
          <span
            className="text-[10.5px] font-mono px-2 py-0.5 rounded-full shrink-0"
            style={{ background: 'var(--surface)', color: snapshot?.mcpListening ? 'var(--ok)' : 'var(--muted)' }}
          >
            {snapshot?.mcpListening && snapshot.mcpPort ? `:${snapshot.mcpPort}` : '대기'}
          </span>
        </button>

        {advancedOpen && (
          <div className="border-t p-4 space-y-4" style={{ borderColor: 'var(--border)' }}>
            {/* 실시간 런타임 상태 바 */}
            <div className="space-y-2">
              <div className="flex items-center justify-between px-0.5">
                <div className="text-[11.5px] font-semibold" style={{ color: 'var(--muted)' }}>
                  실시간 런타임 상태
                </div>
                <button
                  type="button"
                  onClick={onRefreshStatus}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ color: 'var(--muted)' }}
                >
                  <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
                  <span>새로고침</span>
                </button>
              </div>
              <div
                className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[11.5px]"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-3.5 flex-wrap">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ background: snapshot?.mcpListening ? 'var(--ok)' : 'var(--muted)' }}
                    />
                    <span className="font-medium font-mono">
                      MCP {snapshot?.mcpListening && snapshot.mcpPort ? `127.0.0.1:${snapshot.mcpPort}` : '대기'}
                    </span>
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    실행 워커{' '}
                    <strong className="num" style={{ color: 'var(--fg)' }}>
                      {snapshot?.activeTaskCount ?? 0}
                    </strong>
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    대기{' '}
                    <strong className="num" style={{ color: 'var(--fg)' }}>
                      {snapshot?.queuedTaskCount ?? 0}
                    </strong>
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    쿨다운{' '}
                    <strong
                      className="num"
                      style={{ color: (snapshot?.cooldowns.length ?? 0) > 0 ? 'var(--warn)' : 'var(--fg)' }}
                    >
                      {snapshot?.cooldowns.length ?? 0}
                    </strong>
                  </span>
                  <span style={{ color: 'var(--muted)' }}>
                    브레이크{' '}
                    <strong
                      style={{
                        color: snapshot && snapshot.brakeState !== 'closed' ? 'var(--danger)' : 'var(--ok)',
                      }}
                    >
                      {snapshot?.brakeState ?? 'closed'}
                    </strong>
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {(snapshot?.cooldowns.length ?? 0) > 0 && (
                    <button
                      type="button"
                      disabled={clearingCooldownKey !== null}
                      onClick={onClearCooldown}
                      className="px-2 py-1 rounded-lg text-[11px] font-medium cursor-pointer hover:bg-[var(--surface)] disabled:opacity-50"
                      style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                    >
                      쿨다운 해제
                    </button>
                  )}
                  {snapshot && snapshot.brakeState !== 'closed' && (
                    <button
                      type="button"
                      disabled={resettingBrake}
                      onClick={onResetBrake}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-50"
                      style={{ background: 'var(--danger)', color: '#fff' }}
                    >
                      <RotateCcw size={10} className={resettingBrake ? 'animate-spin' : ''} />
                      <span>브레이크 리셋</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            <SchemaSettingsForm
              schema={ADVANCED_ORCHESTRATOR_SCHEMA}
              values={cfg}
              onChange={(patch) => onPatchConfig(patch as Partial<OrchestratorPluginConfig>)}
            />
          </div>
        )}
      </div>
    </div>
  );
};
