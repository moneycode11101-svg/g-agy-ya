import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Award,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  FlaskConical,
  Gauge,
  Lock,
  MessageSquarePlus,
  Network,
  RefreshCw,
  RotateCcw,
  Route,
  ShieldAlert,
  Sparkles,
  Square,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import {
  SchemaSettingsForm,
  type DeskClientContext,
} from '../../kernel/client';
import type { AgentAdapterId } from '../../shared/agentProtocol';
import type { AgyAgentProfile } from '../agent-agy/types';
import { fmtAgo, shortModelLabel } from '../../utils/formatKo';
import {
  MOONSHOT_MVP_SUMMARY,
  OFFICIAL_14WAY_META,
  OFFICIAL_14WAY_ROWS,
  ORCHESTRATION_MODE_META,
  VERIFIED_RECIPES,
  computeParetoFrontierIds,
  filterOfficial14WayRows,
  resolveEffectiveRecipe,
  sortOfficial14WayRows,
  type BenchFilterKey,
  type BenchSortKey,
  type OfficialBenchRow,
} from './benchmarks';
import { DEFAULT_DELEGATION_PROMPTS } from './defaults';
import { ADVANCED_ORCHESTRATOR_SCHEMA } from './manifest';
import type {
  CooldownRecord,
  OrchestrationMode,
  OrchestrationRecipeId,
  OrchestratorCliCheckResult,
  OrchestratorPluginConfig,
  OrchestratorRole,
  OrchestratorStatusSnapshot,
  OrchestratorTaskStatus,
  QuotaHealthState,
  QuotaScopeKey,
  RouteProvenance,
  RouteResolutionDecision,
  UsageReservePolicy,
  WatchdogStage,
} from './types';

export interface OrchestratorPaneProps {
  readonly ctx: DeskClientContext<OrchestratorPluginConfig>;
  readonly cfg: OrchestratorPluginConfig;
  readonly snapshot: OrchestratorStatusSnapshot | null;
  readonly agyProfiles?: readonly AgyAgentProfile[];
  readonly defaultAgentProfile?: string;
  readonly onSetDefaultAgentProfile?: (profileId: string) => void;
  readonly focusPromptsSection?: boolean;
  readonly onFocusedPromptsSection?: () => void;
  readonly cliCheck: OrchestratorCliCheckResult | null;
  readonly checkingCli: boolean;
  readonly runningHeartbeat?: boolean;
  readonly routingPreviews: Partial<Record<OrchestratorRole, RouteResolutionDecision>>;
  readonly loading: boolean;
  readonly loadingRouting: boolean;
  readonly connectionState: 'connecting' | 'connected' | 'reconnecting';
  readonly lastError: string | null;
  readonly cancellingTaskIds: Record<string, boolean>;
  readonly clearingCooldownKey: string | null;
  readonly resettingBrake: boolean;
  readonly onPatchConfig: (patch: Partial<OrchestratorPluginConfig>) => void;
  readonly divergentChatCount?: number;
  readonly onApplyModeToAllChats?: () => void;
  readonly onCheckCli: () => void;
  readonly onRunQuotaHeartbeat?: () => void;
  readonly onRefreshStatus: () => void;
  readonly onRefreshRouting: () => void;
  readonly onCancelTask: (taskId: string) => void;
  readonly onClearCooldown: (adapterId?: string, quotaScope?: QuotaScopeKey) => void;
  readonly onResetBrake: () => void;
}

const CLI_PROVIDERS: readonly {
  readonly id: AgentAdapterId;
  readonly name: string;
  readonly shortName: string;
  readonly color: string;
  readonly roleHint: string;
}[] = [
  { id: 'agent-agy', name: '반중력 (agy)', shortName: '반중력', color: '#3b82f6', roleHint: '지휘 · 네온' },
  { id: 'agent-claude', name: 'Claude Code', shortName: 'Claude', color: '#d97706', roleHint: '오푸스 · 페이블' },
  { id: 'agent-codex', name: 'Codex CLI', shortName: 'Codex', color: '#10b981', roleHint: '6.3 아스트라' },
  { id: 'agent-pi', name: 'Pi', shortName: 'Pi', color: '#ea9162', roleHint: 'Pi Harness' },
];

const MODE_CARDS: readonly {
  readonly id: OrchestrationMode;
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly metricLine: string;
}[] = [
  {
    id: 'solo',
    title: '단독',
    badge: '기준선',
    summary: '현재 채팅창 모델 단독 실행 · 외부 워커 위임 꺼짐',
    metricLine: '82.00점 · 577초 · 순 93k',
  },
  {
    id: 'efficiency',
    title: '효율',
    badge: '기본 추천 · 가성비 자동',
    summary: '단순 질문은 바로 응답 · 복합 작업은 20분 하트비트 3사 쿼타 기준 최적 가성비 조합 자동 배치',
    metricLine: '89.50~90.25점 · 파레토 + 잉여 자동 소진',
  },
  {
    id: 'performance',
    title: '성능',
    badge: '합의 공동 1등 · 3사',
    summary: '네온 지휘 → 오푸스 + 아스트라 교차 검증 · 최고 품질 우선',
    metricLine: '90.25점 · 549초 · 순 141k',
  },
];

const RESERVE_OPTIONS: readonly { readonly value: UsageReservePolicy; readonly label: string }[] = [
  { value: 'auto', label: '자동 우회' },
  { value: 'confirm', label: '확인 후 전환' },
  { value: 'fail-closed', label: '차단' },
];

const PREVIEW_ROLES: readonly OrchestratorRole[] = ['planner', 'coder', 'reviewer', 'researcher', 'fast'];

const ROLE_LABELS: Record<OrchestratorRole, string> = {
  planner: '기획',
  coder: '구현',
  reviewer: '리뷰',
  researcher: '조사',
  fast: '고속',
  general: '일반',
};

const WATCHDOG_LABELS: Record<WatchdogStage, string> = {
  idle: '대기',
  connecting: '연결 중',
  requesting: '요청 중',
  streaming: '스트리밍',
  tool_running: '도구 실행',
  awaiting_user: '사용자 대기',
  retrying: '재시도 중',
  settled: '완료',
};

const TASK_STATUS_META: Record<
  OrchestratorTaskStatus,
  { label: string; color: string; active: boolean }
> = {
  queued: { label: '대기', color: 'var(--muted)', active: true },
  running: { label: '실행 중', color: 'var(--accent)', active: true },
  awaiting_user: { label: '확인 대기', color: 'var(--warn)', active: true },
  completed: { label: '완료', color: 'var(--ok)', active: false },
  failed: { label: '실패', color: 'var(--danger)', active: false },
  cancelled: { label: '취소됨', color: 'var(--muted)', active: false },
  stalled: { label: '스톨 중단', color: 'var(--danger)', active: false },
};

const PROVENANCE_LABELS: Partial<Record<RouteProvenance, string>> = {
  direct_pin: '직접 고정',
  explicit_target: '명시 지정',
  user_role_override: '역할 설정',
  quota_optimized: '가성비 자동',
  role_primary: '역할 기본',
  quota_fallback: '쿼타 폴백',
  cooldown_fallback: '쿨다운 폴백',
  system_default: '시스템 기본',
};

const QUOTA_BADGE_META: Record<QuotaHealthState, { label: string; color: string }> = {
  healthy: { label: '여유', color: 'var(--ok)' },
  warning: { label: '주의', color: 'var(--warn)' },
  danger: { label: '위험', color: 'var(--danger)' },
  depleted: { label: '소진', color: 'var(--danger)' },
  unknown: { label: '확인 전', color: 'var(--muted)' },
};

function adapterDisplay(adapterId: string): { label: string; color: string } {
  if (adapterId === 'agent-agy') return { label: '반중력', color: '#3b82f6' };
  if (adapterId === 'agent-claude') return { label: 'Claude', color: '#d97706' };
  if (adapterId === 'agent-codex') return { label: 'Codex', color: '#10b981' };
  if (adapterId === 'agent-pi') return { label: 'Pi', color: '#ea9162' };
  return { label: adapterId, color: 'var(--muted)' };
}

function formatRemainingMs(expiresAtMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}분`;
  const h = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${h}시간 ${remMin}분` : `${h}시간`;
}

// ============================================================================
// Interactive 2D Pareto Chart (Consensus Score vs Elapsed Time, Bubble = Tokens)
// ============================================================================

const ParetoScatterChart: React.FC<{
  rows: readonly OfficialBenchRow[];
  activeRecipeId: string;
  onApplyRecipe: (recipeId: Exclude<OrchestrationRecipeId, 'auto'>) => void;
}> = ({ rows, activeRecipeId, onApplyRecipe }) => {
  const frontierIds = useMemo(() => computeParetoFrontierIds(rows), [rows]);
  const frontierSet = useMemo(() => new Set(frontierIds), [frontierIds]);

  const [selectedId, setSelectedId] = useState<string>('arm7');
  const selectedRow = useMemo(
    () => rows.find((r) => r.id === selectedId) ?? rows[0],
    [rows, selectedId]
  );

  // Chart dimensions
  const W = 680;
  const H = 290;
  const padL = 48;
  const padR = 26;
  const padT = 22;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minSec = 250;
  const maxSec = 640;
  const minScore = 78;
  const maxScore = 92;

  const toX = (sec: number) =>
    padL + Math.max(0, Math.min(1, (sec - minSec) / (maxSec - minSec))) * plotW;
  const toY = (score: number) =>
    padT + (1 - Math.max(0, Math.min(1, (score - minScore) / (maxScore - minScore)))) * plotH;
  const toR = (tokensK: number) => 5 + Math.max(0, Math.min(1, (tokensK - 55) / 160)) * 7;

  const frontierPoints = useMemo(() => {
    const byId = new Map(rows.map((r) => [r.id, r]));
    return frontierIds
      .map((id) => byId.get(id))
      .filter((r): r is OfficialBenchRow => Boolean(r))
      .map((r) => `${toX(r.elapsedSec).toFixed(1)},${toY(r.consensusScore).toFixed(1)}`)
      .join(' ');
  }, [rows, frontierIds]);

  const xTicks = [300, 400, 500, 600];
  const yTicks = [80, 84, 88, 92];

  const selectedRecipe = selectedRow?.recipeId
    ? VERIFIED_RECIPES.find((r) => r.id === selectedRow.recipeId) ?? null
    : null;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap text-[11px]" style={{ color: 'var(--muted)' }}>
        <span>왼쪽 위(빠르고 고득점)일수록 파레토 최적 · 점 크기는 순토큰(k) 비례</span>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="w-2.5 h-2.5 rounded-full" style={{ background: 'var(--accent)' }} />
            <span>파레토 프론티어</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span
              className="w-2.5 h-2.5 rounded-full border border-dashed"
              style={{ borderColor: 'var(--muted)' }}
            />
            <span>카본 (자동 제외)</span>
          </span>
        </div>
      </div>

      <div
        className="rounded-xl border p-3 overflow-hidden"
        style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full max-w-[820px] mx-auto h-auto block select-none"
          role="img"
          aria-label="14-Way 2D 파레토 맵 (품질 vs 속도)"
        >
          {/* Horizontal grid lines */}
          {yTicks.map((score) => {
            const y = toY(score);
            return (
              <g key={`y-${score}`}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="var(--border)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                <text
                  x={padL - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--muted)"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {score}
                </text>
              </g>
            );
          })}

          {/* Vertical grid lines */}
          {xTicks.map((sec) => {
            const x = toX(sec);
            return (
              <g key={`x-${sec}`}>
                <line
                  x1={x}
                  y1={padT}
                  x2={x}
                  y2={H - padB}
                  stroke="var(--border)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                <text
                  x={x}
                  y={H - padB + 15}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--muted)"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                >
                  {sec}초
                </text>
              </g>
            );
          })}

          {/* Axes */}
          <line x1={padL} y1={padT} x2={padL} y2={H - padB} stroke="var(--border-strong)" strokeWidth="1" />
          <line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="var(--border-strong)" strokeWidth="1" />

          {/* Axis labels */}
          <text x={padL + plotW / 2} y={H - 6} textAnchor="middle" fontSize="10.5" fill="var(--muted)">
            소요 시간 (초 · 왼쪽일수록 빠름)
          </text>
          <text
            x={13}
            y={padT + plotH / 2}
            textAnchor="middle"
            fontSize="10.5"
            fill="var(--muted)"
            transform={`rotate(-90 13 ${padT + plotH / 2})`}
          >
            합의 점수
          </text>

          {/* Pareto Frontier Polyline */}
          {frontierPoints && (
            <polyline
              points={frontierPoints}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="1.75"
              strokeDasharray="5 4"
              opacity="0.72"
            />
          )}

          {/* Data Points */}
          {rows.map((row) => {
            const cx = toX(row.elapsedSec);
            const cy = toY(row.consensusScore);
            const r = toR(row.netTokensK);
            const isFrontier = frontierSet.has(row.id);
            const isSelected = selectedRow?.id === row.id;
            const isActive = Boolean(row.recipeId && row.recipeId === activeRecipeId);

            // Non-overlapping label placement per data point
            let labelAlign: 'start' | 'middle' | 'end' = cx > W - 190 ? 'end' : 'start';
            let labelDx = labelAlign === 'end' ? -(r + 8) : r + 8;
            let labelDy = 3.5;
            if (row.id === 'arm7') {
              labelAlign = 'middle';
              labelDx = 0;
              labelDy = -(r + 9);
            } else if (row.id === 'arm9') {
              labelAlign = 'end';
              labelDx = -(r + 8);
              labelDy = -9;
            } else if (row.id === 'arm2') {
              labelAlign = 'end';
              labelDx = -(r + 14);
              labelDy = 17;
            } else if (row.id === 'arm13') {
              labelAlign = 'start';
              labelDx = -(r);
              labelDy = r + 15;
            } else if (row.id === 'arm5') {
              labelAlign = 'end';
              labelDx = -(r + 8);
              labelDy = 3.5;
            }

            return (
              <g
                key={row.id}
                className="cursor-pointer"
                onMouseEnter={() => setSelectedId(row.id)}
                onClick={() => setSelectedId(row.id)}
              >
                {isSelected && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={r + 5}
                    fill="none"
                    stroke={isFrontier ? 'var(--accent)' : 'var(--fg-soft)'}
                    strokeWidth="1.5"
                    opacity="0.55"
                  />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill={
                    row.excludedFromAuto
                      ? 'var(--surface)'
                      : isFrontier
                        ? 'var(--accent)'
                        : row.rank <= 3
                          ? 'var(--accent)'
                          : 'var(--muted)'
                  }
                  fillOpacity={row.excludedFromAuto ? 0.9 : isFrontier || isSelected ? 0.92 : 0.52}
                  stroke={isActive ? 'var(--fg)' : row.excludedFromAuto ? 'var(--muted)' : 'var(--card)'}
                  strokeWidth={isActive ? 2 : 1.5}
                  strokeDasharray={row.excludedFromAuto ? '2.5 2' : undefined}
                />
                {(isFrontier || isSelected || row.rank <= 3 || row.id === 'arm5') && (
                  <text
                    x={cx + labelDx}
                    y={cy + labelDy}
                    textAnchor={labelAlign}
                    fontSize="10.5"
                    fontWeight={isSelected || isFrontier ? 600 : 500}
                    fill={row.excludedFromAuto ? 'var(--muted)' : 'var(--fg)'}
                    stroke="var(--bg)"
                    strokeWidth="3.5"
                    paintOrder="stroke"
                    strokeLinejoin="round"
                  >
                    #{row.rank} {row.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Selected point detail strip */}
      {selectedRow && (
        <div
          className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap text-[12px]"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono text-[11px] font-bold" style={{ color: 'var(--accent)' }}>
                #{selectedRow.rank}
              </span>
              <span className="font-semibold" style={{ color: 'var(--fg)' }}>
                {selectedRow.label}
              </span>
              {selectedRow.badge && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                  style={{ background: 'var(--card)', color: 'var(--fg-soft)' }}
                >
                  {selectedRow.badge}
                </span>
              )}
              {frontierSet.has(selectedRow.id) && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-md font-semibold"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 14%, var(--card))',
                    color: 'var(--accent)',
                  }}
                >
                  파레토 최적
                </span>
              )}
            </div>
            <div className="text-[11px] font-mono" style={{ color: 'var(--muted)' }}>
              합의 {selectedRow.consensusScore.toFixed(2)}점 · Gem {selectedRow.geminiScore.toFixed(1)}(#{selectedRow.geminiRank}) · Cld{' '}
              {selectedRow.claudeScore.toFixed(1)}(#{selectedRow.claudeRank}) · {selectedRow.elapsedSec}초 · 순{' '}
              {selectedRow.netTokensK}k
            </div>
          </div>

          {selectedRecipe && (
            <button
              type="button"
              onClick={() => onApplyRecipe(selectedRecipe.id)}
              className="px-3 py-1.5 rounded-lg text-[11.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 shrink-0"
              style={{
                background:
                  activeRecipeId === selectedRecipe.id
                    ? 'color-mix(in srgb, var(--accent) 14%, var(--card))'
                    : 'var(--accent)',
                color: activeRecipeId === selectedRecipe.id ? 'var(--accent)' : '#fff',
              }}
            >
              {activeRecipeId === selectedRecipe.id ? '현재 적용 중' : '이 레시피 적용'}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

// ============================================================================
// Main Dedicated Standalone Page (`paneType: 'orchestrator'`)
// ============================================================================

export const OrchestratorPane: React.FC<OrchestratorPaneProps> = ({
  ctx,
  cfg,
  snapshot,
  agyProfiles = [],
  defaultAgentProfile = 'default',
  onSetDefaultAgentProfile,
  focusPromptsSection = false,
  onFocusedPromptsSection,
  cliCheck,
  checkingCli,
  runningHeartbeat = false,
  routingPreviews,
  loading,
  loadingRouting,
  connectionState,
  lastError,
  cancellingTaskIds,
  clearingCooldownKey,
  resettingBrake,
  onPatchConfig,
  divergentChatCount = 0,
  onApplyModeToAllChats,
  onCheckCli,
  onRunQuotaHeartbeat,
  onRefreshStatus,
  onRefreshRouting,
  onCancelTask,
  onClearCooldown,
  onResetBrake,
}) => {
  const [benchTab, setBenchTab] = useState<'14way' | 'pareto' | 'moonshot'>('14way');
  const [benchSort, setBenchSort] = useState<BenchSortKey>('consensus');
  const [benchFilter, setBenchFilter] = useState<BenchFilterKey>('all');
  const [taskFilter, setTaskFilter] = useState<'all' | 'active'>('all');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [expandedProfileId, setExpandedProfileId] = useState<string | null>(null);
  const [editingPromptMode, setEditingPromptMode] = useState<OrchestrationMode | null>(null);
  const [promptDraft, setPromptDraft] = useState('');
  const promptsSectionRef = useRef<HTMLElement | null>(null);
  const [, setNowTick] = useState(0);

  useEffect(() => {
    if (!focusPromptsSection) return;
    promptsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onFocusedPromptsSection?.();
  }, [focusPromptsSection, onFocusedPromptsSection]);

  const startEditingPrompt = (m: OrchestrationMode) => {
    const existing = cfg.delegationPrompts?.[m];
    setPromptDraft(
      typeof existing === 'string' && existing.trim() ? existing : DEFAULT_DELEGATION_PROMPTS[m]
    );
    setEditingPromptMode(m);
  };

  const savePromptDraft = () => {
    if (!editingPromptMode) return;
    const trimmed = promptDraft.trim();
    const defaultText = DEFAULT_DELEGATION_PROMPTS[editingPromptMode].trim();
    const prev = { ...(cfg.delegationPrompts || {}) };
    if (!trimmed || trimmed === defaultText) {
      delete prev[editingPromptMode];
    } else {
      prev[editingPromptMode] = promptDraft;
    }
    onPatchConfig({ delegationPrompts: prev });
    setEditingPromptMode(null);
  };

  useEffect(() => {
    onRefreshStatus();
    onRefreshRouting();
    const id = window.setInterval(() => setNowTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, [onRefreshStatus, onRefreshRouting]);

  // Refresh live role routing preview whenever mode/preset/role overrides or heartbeat optimal plan change
  useEffect(() => {
    onRefreshRouting();
  }, [
    cfg.enabled,
    cfg.orchestrationMode,
    cfg.recipePreset,
    cfg.quotaAutoOptimize,
    cfg.usageReservePolicy,
    cfg.plannerAdapter,
    cfg.coderAdapter,
    cfg.reviewerAdapter,
    cfg.researcherAdapter,
    cfg.fastAdapter,
    snapshot?.optimalPlan?.activeRecipeId,
    snapshot?.quotaHeartbeat?.lastRunAtMs,
    onRefreshRouting,
  ]);

  const isEnabled = cfg.enabled !== false;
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
  const reservePolicy: UsageReservePolicy =
    cfg.usageReservePolicy === 'confirm' || cfg.usageReservePolicy === 'fail-closed'
      ? cfg.usageReservePolicy
      : 'auto';
  const moonshotBoost = Boolean(cfg.moonshotBoost);

  const installedIds: readonly AgentAdapterId[] =
    cliCheck?.installedIds ?? snapshot?.installedAdapters ?? ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'];
  const installedSet = useMemo(() => new Set(installedIds), [installedIds]);

  const resolved = useMemo(
    () =>
      resolveEffectiveRecipe({
        mode,
        recipePreset,
        installedAdapters: installedIds,
      }),
    [mode, recipePreset, installedIds]
  );

  const liveOptimalPlan =
    mode !== 'solo' && recipePreset === 'auto'
      ? (snapshot?.optimalPlansByMode?.[mode] ??
        (snapshot?.optimalPlan?.mode === mode ? snapshot.optimalPlan : null))
      : null;

  const effectiveRecipeId = liveOptimalPlan?.activeRecipeId ?? resolved.id;
  const effectiveRecipeTitle = liveOptimalPlan?.recipeTitle ?? resolved.title;
  const effectiveLeadLabel = liveOptimalPlan?.leadLabel ?? resolved.leadLabel;
  const effectiveWorkersLabel = liveOptimalPlan?.workersLabel ?? resolved.workersLabel;
  const effectiveFallbackChain = liveOptimalPlan?.fallbackChain ?? resolved.fallbackChain;
  const quotaHeartbeat = snapshot?.quotaHeartbeat;
  const providerAbundanceById = useMemo(
    () => new Map((liveOptimalPlan?.providers ?? snapshot?.optimalPlan?.providers ?? []).map((p) => [p.adapterId, p])),
    [liveOptimalPlan?.providers, snapshot?.optimalPlan?.providers]
  );

  const cliStatusById = useMemo(
    () => new Map(cliCheck?.adapters.map((a) => [a.adapterId, a]) ?? []),
    [cliCheck]
  );
  const slotById = useMemo(
    () => new Map(snapshot?.slots.map((s) => [s.adapterId, s]) ?? []),
    [snapshot?.slots]
  );

  const visibleBenchRows = useMemo(
    () => sortOfficial14WayRows(filterOfficial14WayRows(OFFICIAL_14WAY_ROWS, benchFilter), benchSort),
    [benchFilter, benchSort]
  );

  const sortedTasks = useMemo(() => {
    const tasks = snapshot?.tasks ?? [];
    const filtered =
      taskFilter === 'active'
        ? tasks.filter((t) => TASK_STATUS_META[t.status]?.active)
        : tasks;
    return [...filtered].sort((a, b) => {
      const aActive = TASK_STATUS_META[a.status]?.active ? 1 : 0;
      const bActive = TASK_STATUS_META[b.status]?.active ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.createdAtMs - a.createdAtMs;
    });
  }, [snapshot?.tasks, taskFilter]);

  const activeCount = snapshot?.activeTaskCount ?? 0;
  const queuedCount = snapshot?.queuedTaskCount ?? 0;
  const cooldowns = snapshot?.cooldowns ?? [];
  const brakeState = snapshot?.brakeState ?? 'closed';

  const roleConfigAdapter = (role: OrchestratorRole): string => {
    if (role === 'planner') return String(cfg.plannerAdapter || 'agent-agy');
    if (role === 'coder') return String(cfg.coderAdapter || 'agent-codex');
    if (role === 'reviewer') return String(cfg.reviewerAdapter || 'agent-claude');
    if (role === 'researcher') return String(cfg.researcherAdapter || 'agent-agy');
    if (role === 'fast') return String(cfg.fastAdapter || 'agent-agy');
    return 'agent-agy';
  };

  const applyRecipeCard = (recipeId: Exclude<OrchestrationRecipeId, 'auto'>) => {
    const card = VERIFIED_RECIPES.find((c) => c.id === recipeId);
    if (!card) return;
    onPatchConfig({
      enabled: true,
      orchestrationMode: card.recommendedMode,
      recipePreset: card.id,
    });
  };

  const handleRefreshAll = () => {
    onRefreshStatus();
    onRefreshRouting();
  };

  return (
    <div
      data-orchestrator-page="true"
      className="h-full flex flex-col overflow-hidden @container"
      style={{ background: 'var(--bg)', color: 'var(--fg)' }}
    >
      {/* Top Sticky Toolbar (aligned 1:1 with TokenBandPane) */}
      <div
        className="shrink-0 px-5 py-3 border-b flex items-center justify-between gap-3 flex-wrap"
        style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--accent)' }}
          >
            <Network size={15} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-[14px] font-bold truncate">멀티모델 협업</h1>
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-medium"
                style={{
                  background: 'var(--surface)',
                  color: snapshot?.mcpListening ? 'var(--ok)' : 'var(--muted)',
                }}
                title={
                  snapshot?.mcpListening && snapshot.mcpPort
                    ? `로컬 루프백 MCP 서버 127.0.0.1:${snapshot.mcpPort}`
                    : '루프백 MCP 서버 대기 중'
                }
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ background: snapshot?.mcpListening ? 'var(--ok)' : 'var(--muted)' }}
                />
                <span>{snapshot?.mcpListening && snapshot.mcpPort ? `:${snapshot.mcpPort}` : '대기'}</span>
              </span>
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={{
                  background:
                    !isEnabled || mode === 'solo'
                      ? 'var(--surface)'
                      : 'color-mix(in srgb, var(--accent) 14%, transparent)',
                  color: !isEnabled || mode === 'solo' ? 'var(--muted)' : 'var(--accent)',
                }}
              >
                <span>{isEnabled ? `${ORCHESTRATION_MODE_META[mode].label} 모드` : '협업 꺼짐'}</span>
                {isEnabled && moonshotBoost && mode !== 'solo' && (
                  <Sparkles size={10} style={{ color: 'var(--warn)' }} />
                )}
              </span>
              {(activeCount > 0 || queuedCount > 0) && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold num"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                    color: 'var(--accent)',
                  }}
                >
                  <span className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: 'var(--accent)' }} />
                  <span>워커 {activeCount + queuedCount}</span>
                </span>
              )}
            </div>
            <p className="text-[11.5px] truncate" style={{ color: 'var(--muted)' }}>
              단독·효율·성능 협업 모드, 검증 레시피, 공식 14-Way 벤치마크, 실시간 워커 및 자동 한도 우회를 설정합니다.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {/* Master Enable Switch Pill */}
          <button
            type="button"
            role="switch"
            aria-checked={isEnabled}
            onClick={() => onPatchConfig({ enabled: !isEnabled })}
            className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[12px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)]"
            style={{
              background:
                isEnabled && mode !== 'solo'
                  ? 'color-mix(in srgb, var(--ok) 8%, var(--card))'
                  : 'var(--card)',
              borderColor:
                isEnabled && mode !== 'solo'
                  ? 'color-mix(in srgb, var(--ok) 32%, var(--border))'
                  : 'var(--border)',
              color: isEnabled && mode !== 'solo' ? 'var(--fg)' : 'var(--muted)',
            }}
            title={
              !isEnabled
                ? '멀티모델 협업 꺼짐 — 클릭해 켜기'
                : mode === 'solo'
                  ? '엔진은 준비되어 있으나 현재 단독 모드입니다 · 효율/성능 선택 시 협업 시작'
                  : '멀티모델 협업 켜짐 — 클릭해 끄기'
            }
          >
            <span
              className="w-2 h-2 rounded-full"
              style={{
                background:
                  isEnabled && mode !== 'solo'
                    ? 'var(--ok)'
                    : isEnabled
                      ? 'var(--fg-soft)'
                      : 'var(--muted)',
              }}
            />
            <span>
              {!isEnabled ? '협업 꺼짐' : mode === 'solo' ? '단독 대기' : '협업 켜짐'}
            </span>
          </button>

          <button
            type="button"
            disabled={checkingCli}
            onClick={onCheckCli}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] disabled:opacity-60"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            title="LLM 토큰을 소모하지 않고 설치·쿼타·연결 상태만 10초 내로 점검합니다"
          >
            <Cpu size={12} className={checkingCli ? 'animate-spin' : ''} />
            <span>{checkingCli ? '연결 확인 중...' : '내 CLI 연결 확인'}</span>
          </button>

          <button
            type="button"
            onClick={handleRefreshAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)]"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            title="상태 및 역할 라우팅 새로고침"
          >
            <RefreshCw size={12} className={loading || loadingRouting ? 'animate-spin' : ''} />
            <span>새로고침</span>
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto scroll-thin p-5 space-y-6">
        {/* Connection Warning */}
        {(lastError || connectionState === 'reconnecting') && (
          <div
            className="rounded-xl border px-4 py-2.5 text-[12px] flex items-center justify-between gap-3"
            style={{
              background: 'color-mix(in srgb, var(--warn) 8%, var(--surface))',
              borderColor: 'color-mix(in srgb, var(--warn) 35%, var(--border))',
              color: 'var(--fg-soft)',
            }}
          >
            <span className="truncate">
              {lastError
                ? `호스트 오케스트레이터 재연결 중 (${lastError})`
                : '호스트 오케스트레이터에 다시 연결하는 중…'}
            </span>
            <button
              type="button"
              onClick={handleRefreshAll}
              className="px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer hover:bg-[var(--card)] shrink-0"
              style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            >
              다시 연결
            </button>
          </div>
        )}

        {/* Circuit Breaker Banner */}
        {brakeState !== 'closed' && (
          <div
            className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-3"
            style={{
              background: 'color-mix(in srgb, var(--danger) 10%, var(--card))',
              borderColor: 'color-mix(in srgb, var(--danger) 35%, var(--border))',
            }}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <ShieldAlert size={16} style={{ color: 'var(--danger)' }} className="shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-semibold text-[13px]" style={{ color: 'var(--danger)' }}>
                  {brakeState === 'open'
                    ? '서킷 브레이크 열림 — 비대면 위임이 일시 차단되었습니다'
                    : '서킷 브레이크 복구 프로브 중'}
                </div>
                {snapshot?.brakeReason && (
                  <div className="text-[12px] mt-0.5 break-words" style={{ color: 'var(--fg-soft)' }}>
                    {snapshot.brakeReason}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={resettingBrake}
              onClick={onResetBrake}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-semibold cursor-pointer shrink-0 disabled:opacity-50"
              style={{ background: 'var(--danger)', color: '#fff' }}
            >
              <RotateCcw size={12} className={resettingBrake ? 'animate-spin' : ''} />
              <span>브레이크 리셋</span>
            </button>
          </div>
        )}

        {/* Section 1: 협업 모드 · 한도 우회 · 문샷 별동대 */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase" style={{ color: 'var(--muted)' }}>
              협업 모드 & 안전 제어
            </h2>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                새 채팅 기본값 · 미고정 채팅 탭에 즉시 반영
              </span>
              {divergentChatCount > 0 && onApplyModeToAllChats && (
                <button
                  type="button"
                  data-orchestrator-apply-all="true"
                  onClick={onApplyModeToAllChats}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)]"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 10%, var(--card))',
                    borderColor: 'color-mix(in srgb, var(--accent) 35%, var(--border))',
                    color: 'var(--accent)',
                  }}
                  title="개별 설정된 열린 채팅 탭까지 현재 전역 모드로 일괄 동기화합니다"
                >
                  열린 채팅 {divergentChatCount}개에도 적용
                </button>
              )}
            </div>
          </div>

          {/* 3-Mode Hero Cards */}
          <div className="grid grid-cols-1 @[680px]:grid-cols-3 gap-3">
            {MODE_CARDS.map((card) => {
              const selected = isEnabled && mode === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  data-orchestrator-page-mode={card.id}
                  aria-pressed={selected}
                  onClick={() =>
                    onPatchConfig({
                      enabled: true,
                      orchestrationMode: card.id,
                      recipePreset: 'auto',
                    })
                  }
                  className="text-left rounded-2xl border p-4 space-y-2 cursor-pointer transition-all hover:bg-[var(--surface)]"
                  style={{
                    background: selected
                      ? 'color-mix(in srgb, var(--accent) 7%, var(--card))'
                      : 'var(--card)',
                    borderColor: selected ? 'var(--accent)' : 'var(--border)',
                    boxShadow: 'var(--shadow-sm)',
                    opacity: isEnabled ? 1 : 0.65,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[14px] font-bold" style={{ color: selected ? 'var(--accent)' : 'var(--fg)' }}>
                      {card.title}
                    </span>
                    <span
                      className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full"
                      style={{
                        background: selected
                          ? 'color-mix(in srgb, var(--accent) 16%, var(--surface))'
                          : 'var(--surface)',
                        color: selected ? 'var(--accent)' : 'var(--muted)',
                      }}
                    >
                      {card.badge}
                    </span>
                  </div>
                  <p className="text-[12px] leading-relaxed" style={{ color: 'var(--fg-soft)' }}>
                    {card.summary}
                  </p>
                  <div className="text-[11px] font-mono pt-0.5" style={{ color: 'var(--muted)' }}>
                    {card.metricLine}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Quota Auto-Fallback Policy + Moonshot Boost Toggle */}
          <div className="grid grid-cols-1 @[760px]:grid-cols-2 gap-3">
            <div
              className="rounded-2xl border px-4 py-3.5 flex items-center justify-between gap-3 flex-wrap"
              style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
            >
              <div className="min-w-0">
                <div className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
                  한도 85% 도달 시 자동 우회
                </div>
                <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                  특정 회사 쿼타 위험 구간 진입 시 타사 모델로 자동 전환 (카본 제외)
                </div>
              </div>
              <div
                className="inline-flex items-center rounded-lg p-0.5 border text-[11.5px] shrink-0"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                {RESERVE_OPTIONS.map((opt) => {
                  const active = reservePolicy === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onPatchConfig({ usageReservePolicy: opt.value })}
                      className="px-2.5 py-1 rounded-md cursor-pointer transition-colors"
                      style={{
                        background: active ? 'var(--card)' : 'transparent',
                        color: active ? 'var(--fg)' : 'var(--muted)',
                        fontWeight: active ? 600 : 400,
                        boxShadow: active ? 'var(--shadow-sm)' : undefined,
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              className="rounded-2xl border px-4 py-3.5 flex items-center justify-between gap-3"
              style={{
                background:
                  moonshotBoost && mode !== 'solo'
                    ? 'color-mix(in srgb, var(--warn) 6%, var(--card))'
                    : 'var(--card)',
                borderColor:
                  moonshotBoost && mode !== 'solo'
                    ? 'color-mix(in srgb, var(--warn) 35%, var(--border))'
                    : 'var(--border)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold flex-wrap">
                  <Sparkles size={13} style={{ color: moonshotBoost && mode !== 'solo' ? 'var(--warn)' : 'var(--muted)' }} />
                  <span>+ 문샷 별동대 (최적화·난제 돌파)</span>
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full font-medium"
                    style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                  >
                    일상 개발 OFF 권장
                  </span>
                </div>
                <div className="text-[11.5px] mt-0.5 leading-relaxed" style={{ color: 'var(--muted)' }}>
                  정석 워커 외 파격 가설 워커 1개를 병렬 투입하고 최종 오푸스 버그 감사를 권장합니다.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={moonshotBoost && mode !== 'solo'}
                disabled={!isEnabled || mode === 'solo'}
                onClick={() => onPatchConfig({ moonshotBoost: !moonshotBoost })}
                className="relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  background:
                    moonshotBoost && isEnabled && mode !== 'solo'
                      ? 'var(--warn)'
                      : 'color-mix(in srgb, var(--fg) 18%, transparent)',
                }}
                title={mode === 'solo' ? '단독 모드에서는 문샷을 사용할 수 없습니다' : '문샷 별동대 토글'}
              >
                <span
                  className="inline-block h-[16px] w-[16px] rounded-full bg-white shadow transition-transform"
                  style={{
                    transform:
                      moonshotBoost && isEnabled && mode !== 'solo' ? 'translateX(19px)' : 'translateX(3px)',
                  }}
                />
              </button>
            </div>
          </div>
        </section>

        {/* Section 1B: 리드 에이전트 & AGY 프로필 + 역할 워커 로스터 */}
        <section className="grid grid-cols-1 @[820px]:grid-cols-2 gap-4" data-orchestrator-roster-section="true">
          {/* 리드 에이전트 & AGY 프로필 */}
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[12px] font-semibold tracking-wide uppercase" style={{ color: 'var(--muted)' }}>
                리드 에이전트 & AGY 프로필
              </h2>
              <span className="text-[10.5px] font-mono truncate" style={{ color: 'var(--muted)' }}>
                ~/.gemini/config/agents/*.md
              </span>
            </div>
            <div
              className="rounded-xl border divide-y divide-[var(--border)] overflow-hidden"
              style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
            >
              {agyProfiles.length === 0 ? (
                <div className="px-4 py-3 text-[12px]" style={{ color: 'var(--muted)' }}>
                  AGY 프로필 목록을 불러오는 중이거나 기본 프로필만 사용 가능합니다.
                </div>
              ) : (
                agyProfiles.map((profile) => {
                  const isDefault = defaultAgentProfile === profile.id;
                  const isExpanded = expandedProfileId === profile.id;
                  const policy = profile.commandExecutionPolicy;
                  const displayName = profile.id === 'default' ? '기본' : profile.name;
                  return (
                    <div key={profile.id} className="px-4 py-3 space-y-2">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
                              {displayName}
                            </span>
                            {profile.isCoordinator && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                                style={{
                                  background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
                                  color: 'var(--accent)',
                                }}
                              >
                                <Lock size={9} />
                                <span>위임 전용</span>
                              </span>
                            )}
                            {isDefault && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                                style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                              >
                                • 기본값
                              </span>
                            )}
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md font-mono"
                              style={{ background: 'var(--bg)', color: 'var(--muted)' }}
                            >
                              {profile.tools && profile.tools.length > 0
                                ? `${profile.tools.length}툴`
                                : '전체 툴'}
                            </span>
                            {policy && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded-md font-mono"
                                style={{
                                  background:
                                    policy.toLowerCase() === 'off'
                                      ? 'color-mix(in srgb, var(--warn) 12%, var(--surface))'
                                      : 'var(--bg)',
                                  color:
                                    policy.toLowerCase() === 'off' ? 'var(--warn)' : 'var(--muted)',
                                }}
                              >
                                cmd:{policy}
                              </span>
                            )}
                          </div>
                          <div className="text-[11.5px] leading-snug" style={{ color: 'var(--muted)' }}>
                            {profile.description}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {profile.bodyPreview && (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() =>
                                setExpandedProfileId(isExpanded ? null : profile.id)
                              }
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                              style={{
                                background: isExpanded ? 'var(--surface)' : 'var(--bg)',
                                borderColor: 'var(--border)',
                                color: 'var(--fg-soft)',
                              }}
                            >
                              <FileText size={10} />
                              <span>{isExpanded ? '닫기' : '규칙'}</span>
                            </button>
                          )}
                          {!isDefault && onSetDefaultAgentProfile && (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => onSetDefaultAgentProfile(profile.id)}
                              className="px-2 py-1 rounded-md border text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] whitespace-nowrap"
                              style={{
                                background: 'var(--card)',
                                borderColor: 'var(--border)',
                                color: 'var(--fg)',
                              }}
                            >
                              기본으로 설정
                            </button>
                          )}
                        </div>
                      </div>

                      {isExpanded && profile.bodyPreview && (
                        <div
                          className="rounded-lg border p-2.5 space-y-1.5"
                          style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                        >
                          {profile.sourcePath && (
                            <div className="text-[10px] font-mono truncate" style={{ color: 'var(--muted)' }}>
                              {profile.sourcePath}
                            </div>
                          )}
                          <pre
                            className="text-[11px] font-mono leading-relaxed whitespace-pre-wrap break-words max-h-56 overflow-y-auto scroll-thin m-0"
                            style={{ color: 'var(--fg-soft)' }}
                          >
                            {profile.bodyPreview}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 역할 워커 로스터 */}
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[12px] font-semibold tracking-wide uppercase" style={{ color: 'var(--muted)' }}>
                역할 워커 로스터
              </h2>
              <span className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                {ORCHESTRATION_MODE_META[mode].label} 모드 기준 · 자동 폴백
              </span>
            </div>
            <div
              className="rounded-xl border divide-y divide-[var(--border)] overflow-hidden"
              style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
            >
              {PREVIEW_ROLES.map((role) => {
                const dec = routingPreviews[role];
                const selectedAdapter = dec?.selected?.adapterId || roleConfigAdapter(role);
                const ad = adapterDisplay(selectedAdapter);
                const effort = dec?.selected?.effort;
                const prov = dec?.provenance ? PROVENANCE_LABELS[dec.provenance] : undefined;
                const fallbackText =
                  dec && dec.skippedReasons.length > 0
                    ? `우회: ${dec.skippedReasons.map((s) => s.candidate).join(', ')}`
                    : dec?.attempted && dec.attempted.length > 1
                      ? `체인: ${dec.attempted.join(' → ')}`
                      : null;
                return (
                  <div key={role} className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold w-11 text-center shrink-0"
                        style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                      >
                        {ROLE_LABELS[role]}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <ProviderIcon adapterId={selectedAdapter} size={12} tone="brand" className="shrink-0" />
                          <span className="text-[12.5px] font-medium" style={{ color: 'var(--fg)' }}>
                            {ad.label}
                          </span>
                          {dec?.selected?.model && (
                            <span className="text-[11px] font-mono truncate" style={{ color: 'var(--muted)' }}>
                              {shortModelLabel(dec.selected.model)}
                            </span>
                          )}
                          {effort && (
                            <span
                              className="text-[10px] font-mono px-1 py-[1px] rounded"
                              style={{ background: 'var(--bg)', color: 'var(--muted)' }}
                            >
                              {effort}
                            </span>
                          )}
                        </div>
                        {fallbackText && (
                          <div className="text-[10.5px] truncate mt-0.5" style={{ color: 'var(--muted)' }}>
                            {fallbackText}
                          </div>
                        )}
                      </div>
                    </div>
                    {prov && (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0 whitespace-nowrap"
                        style={{
                          background: 'var(--surface)',
                          color:
                            dec?.provenance === 'quota_fallback' || dec?.provenance === 'cooldown_fallback'
                              ? 'var(--warn)'
                              : 'var(--muted)',
                        }}
                      >
                        {prov}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Section 1C: 위임 방식 지침 (Mixdog hairline-grouped card + inline drill-in editor) */}
        <section ref={promptsSectionRef} className="space-y-2" data-orchestrator-prompts-section="true">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase" style={{ color: 'var(--muted)' }}>
              위임 방식 지침
            </h2>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              각 모드 전환 시 리드 에이전트에 전달되는 핵심 위임 규칙
            </span>
          </div>

          <div
            className="rounded-xl border overflow-hidden"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
          >
            {editingPromptMode === null ? (
              <div className="divide-y divide-[var(--border)]">
                {(['solo', 'efficiency', 'performance'] as const).map((rowMode) => {
                  const customText = cfg.delegationPrompts?.[rowMode]?.trim();
                  const isModified = Boolean(
                    customText && customText !== DEFAULT_DELEGATION_PROMPTS[rowMode].trim()
                  );
                  const isActiveDefault = mode === rowMode;
                  const summaryLine = (customText || DEFAULT_DELEGATION_PROMPTS[rowMode])
                    .split('\n')[0]
                    .trim();
                  return (
                    <div
                      key={rowMode}
                      className="px-4 py-3 flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
                            {ORCHESTRATION_MODE_META[rowMode].label}
                          </span>
                          {isActiveDefault && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                              style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                            >
                              • 기본
                            </span>
                          )}
                          {isModified && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                              style={{
                                background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
                                color: 'var(--accent)',
                              }}
                            >
                              수정됨
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] truncate" style={{ color: 'var(--muted)' }}>
                          {summaryLine}
                        </div>
                      </div>
                      <button
                        type="button"
                        data-orchestrator-prompt-edit={rowMode}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => startEditingPrompt(rowMode)}
                        className="px-2.5 py-1 rounded-md border text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] whitespace-nowrap shrink-0"
                        style={{
                          background: 'var(--bg)',
                          borderColor: 'var(--border)',
                          color: 'var(--fg)',
                        }}
                      >
                        편집
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-4 space-y-3" data-orchestrator-prompt-editor={editingPromptMode}>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setEditingPromptMode(null)}
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer hover:opacity-80 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] rounded-md px-1 -ml-1"
                    style={{ color: 'var(--fg)' }}
                  >
                    <ArrowLeft size={14} />
                    <span>{ORCHESTRATION_MODE_META[editingPromptMode].label} · 위임 지침</span>
                  </button>
                  <span
                    className="text-[10.5px] px-2 py-0.5 rounded-md font-medium"
                    style={{
                      background:
                        promptDraft.trim() !== DEFAULT_DELEGATION_PROMPTS[editingPromptMode].trim()
                          ? 'color-mix(in srgb, var(--accent) 12%, var(--surface))'
                          : 'var(--surface)',
                      color:
                        promptDraft.trim() !== DEFAULT_DELEGATION_PROMPTS[editingPromptMode].trim()
                          ? 'var(--accent)'
                          : 'var(--muted)',
                    }}
                  >
                    {promptDraft.trim() !== DEFAULT_DELEGATION_PROMPTS[editingPromptMode].trim()
                      ? '수정됨'
                      : '기본 지침'}
                  </span>
                </div>

                <textarea
                  value={promptDraft}
                  onChange={(e) => setPromptDraft(e.target.value)}
                  spellCheck={false}
                  aria-label={`${ORCHESTRATION_MODE_META[editingPromptMode].label} 위임 방식 지침 편집`}
                  className="w-full h-[260px] rounded-lg border p-3 font-mono text-[12px] leading-relaxed resize-y outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  style={{
                    background: 'var(--bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--fg)',
                  }}
                />

                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <button
                    type="button"
                    data-orchestrator-prompt-reset="true"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setPromptDraft(DEFAULT_DELEGATION_PROMPTS[editingPromptMode])}
                    className="px-2.5 py-1.5 rounded-md border text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] whitespace-nowrap"
                    style={{
                      background: 'var(--card)',
                      borderColor: 'var(--border)',
                      color: 'var(--fg-soft)',
                    }}
                  >
                    기본값으로 되돌리기
                  </button>

                  <div className="flex items-center gap-2.5 flex-wrap">
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      저장하면 다음 턴부터 바뀐 지침만 반영됩니다.
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setEditingPromptMode(null)}
                      className="px-2.5 py-1.5 rounded-md border text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] whitespace-nowrap"
                      style={{
                        background: 'var(--card)',
                        borderColor: 'var(--border)',
                        color: 'var(--fg-soft)',
                      }}
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      data-orchestrator-prompt-save="true"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={savePromptDraft}
                      className="px-3 py-1.5 rounded-md text-[11.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] whitespace-nowrap"
                      style={{
                        background: 'var(--accent)',
                        color: '#fff',
                      }}
                    >
                      저장
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Section 2: 3사 CLI 연결 · 동시성 슬롯 · 현재 적용 조합 */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
              <Cpu size={13} />
              <span>3사 CLI 연결 · 20분 쿼타 하트비트 · 현재 자동 매칭</span>
            </h2>
            <div className="flex items-center gap-2 flex-wrap">
              {quotaHeartbeat && (
                <span className="text-[11px] num" style={{ color: 'var(--muted)' }}>
                  {quotaHeartbeat.enabled
                    ? `하트비트 ${Math.round(quotaHeartbeat.intervalMs / 60_000)}분 주기`
                    : '하트비트 꺼짐'}
                  {quotaHeartbeat.lastRunAtMs
                    ? ` · ${fmtAgo(quotaHeartbeat.lastRunAtMs) || '방금'} 측정`
                    : ''}
                  {quotaHeartbeat.enabled && quotaHeartbeat.nextRunAtMs
                    ? ` · 다음 ${formatRemainingMs(quotaHeartbeat.nextRunAtMs)}`
                    : ''}
                </span>
              )}
              {onRunQuotaHeartbeat && (
                <button
                  type="button"
                  data-orchestrator-heartbeat-run="true"
                  disabled={runningHeartbeat || Boolean(quotaHeartbeat?.running)}
                  onClick={onRunQuotaHeartbeat}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface)] disabled:opacity-60"
                  style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
                  title="LLM 토큰을 쓰지 않고 3사 잔여 쿼타를 측정해 최적 가성비 조합을 즉시 갱신합니다"
                >
                  <Activity
                    size={11}
                    className={runningHeartbeat || quotaHeartbeat?.running ? 'animate-pulse' : ''}
                    style={{ color: 'var(--accent)' }}
                  />
                  <span>{runningHeartbeat || quotaHeartbeat?.running ? '측정 중...' : '3사 쿼타 측정'}</span>
                </button>
              )}
              {cliCheck && (
                <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  CLI 점검 {(cliCheck.durationMs / 1000).toFixed(1)}초
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 @[760px]:grid-cols-4 gap-3.5">
            {CLI_PROVIDERS.map((item) => {
              const probe = cliStatusById.get(item.id);
              const isInstalled = probe ? probe.installed : installedSet.has(item.id);
              const slot = slotById.get(item.id);
              const quotaRow = snapshot?.quotaStates.find(
                (q) =>
                  q.adapterId === item.id &&
                  (item.id !== 'agent-agy' || q.quotaScope === 'gemini')
              );
              const abundanceRow = providerAbundanceById.get(item.id);
              const qState: QuotaHealthState = probe?.quotaState ?? quotaRow?.state ?? 'unknown';
              const maxPct = probe?.maxUsedPct ?? quotaRow?.maxUsedPct ?? null;
              const qMeta = QUOTA_BADGE_META[qState] || QUOTA_BADGE_META.unknown;
              const fiveHourRem = abundanceRow?.fiveHourRemainingPct ?? quotaRow?.fiveHourRemainingPct ?? null;
              const weeklyRem = abundanceRow?.weeklyRemainingPct ?? quotaRow?.weeklyRemainingPct ?? null;
              const abundanceRatio = abundanceRow?.weeklyAbundanceRatio ?? quotaRow?.weeklyAbundanceRatio ?? null;
              const abundanceScore = abundanceRow?.abundanceScore ?? quotaRow?.abundanceScore ?? null;
              const slotActive = slot?.active ?? 0;
              const slotLimit = slot?.limit ?? (item.id === 'agent-codex' ? 4 : item.id === 'agent-agy' || item.id === 'agent-pi' ? 3 : 2);
              const slotQueued = slot?.queued ?? 0;
              const slotPct = slotLimit > 0 ? Math.min(100, Math.round((slotActive / slotLimit) * 100)) : 0;

              return (
                <div
                  key={item.id}
                  className="rounded-2xl border p-4 flex flex-col justify-between gap-3"
                  style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <ProviderIcon adapterId={item.id} size={15} tone="brand" />
                          <span className="text-[13.5px] font-bold truncate">{item.name}</span>
                        </div>
                        <div className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
                          {isInstalled
                            ? probe?.cliVersion
                              ? `v${probe.cliVersion}${probe.modelCount > 0 ? ` · 모델 ${probe.modelCount}종` : ''}`
                              : item.roleHint
                            : '미설치 또는 로그인 필요'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {isInstalled ? (
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold num"
                            style={{ background: 'var(--surface)', color: probe?.inCooldown ? 'var(--warn)' : qMeta.color }}
                          >
                            <CheckCircle2 size={11} />
                            <span>
                              {probe?.inCooldown
                                ? '쿨다운'
                                : maxPct != null
                                  ? `${Math.round(maxPct)}% · ${qMeta.label}`
                                  : qMeta.label}
                            </span>
                          </span>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                            style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                          >
                            <XCircle size={11} />
                            <span>미연결</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {isInstalled && (fiveHourRem != null || weeklyRem != null) && (
                      <div className="flex items-center justify-between gap-1.5 text-[10.5px] flex-wrap">
                        <span className="num" style={{ color: 'var(--fg-soft)' }}>
                          {fiveHourRem != null ? `5h 잔여 ${fiveHourRem}%` : ''}
                          {fiveHourRem != null && weeklyRem != null ? ' · ' : ''}
                          {weeklyRem != null ? `주간 잔여 ${weeklyRem}%` : ''}
                        </span>
                        {abundanceRatio != null && abundanceRatio >= 1.5 ? (
                          <span
                            className="px-1.5 py-[1px] rounded font-semibold num"
                            style={{
                              background: 'color-mix(in srgb, var(--ok) 14%, var(--surface))',
                              color: 'var(--ok)',
                            }}
                          >
                            {abundanceRatio.toFixed(1)}× 잉여
                          </span>
                        ) : abundanceRatio != null && abundanceRatio < 0.75 ? (
                          <span
                            className="px-1.5 py-[1px] rounded font-semibold num"
                            style={{
                              background: 'color-mix(in srgb, var(--warn) 14%, var(--surface))',
                              color: 'var(--warn)',
                            }}
                          >
                            과소비 ({abundanceRatio.toFixed(1)}×)
                          </span>
                        ) : abundanceScore != null ? (
                          <span className="num" style={{ color: 'var(--muted)' }}>
                            여유도 {abundanceScore}
                          </span>
                        ) : null}
                      </div>
                    )}

                    {/* Concurrency Semaphore Bar */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span style={{ color: 'var(--muted)' }}>동시성 슬롯</span>
                        <span className="num font-semibold" style={{ color: 'var(--fg-soft)' }}>
                          {slotActive} / {slotLimit}
                          {slotQueued > 0 && (
                            <span className="ml-1.5" style={{ color: 'var(--warn)' }}>
                              (+{slotQueued} 대기)
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="track h-[6px]">
                        <div
                          className="track-fill"
                          style={{
                            width: `${slotPct}%`,
                            minWidth: slotActive > 0 ? '6px' : '0px',
                            background: item.color,
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Card Footer Quick Actions */}
                  <div
                    className="pt-2.5 border-t flex items-center justify-between gap-2"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <button
                      type="button"
                      onClick={() => void ctx.commands.execute('hud-token-bar:open-global')}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                      style={{ color: 'var(--muted)' }}
                    >
                      <Gauge size={12} />
                      <span>토큰 밴드</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => ctx.workspace.openTab('chat', { adapterId: item.id })}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer transition-colors hover:opacity-90"
                      style={{
                        background: `color-mix(in srgb, ${item.color} 14%, transparent)`,
                        color: item.color,
                      }}
                    >
                      <MessageSquarePlus size={12} />
                      <span>새 채팅</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Current Effective Matched Recipe Banner */}
          <div
            className="rounded-2xl border px-4 py-3 space-y-1.5"
            style={{
              background: liveOptimalPlan?.dynamicApplied
                ? 'color-mix(in srgb, var(--accent) 5%, var(--surface))'
                : 'var(--surface)',
              borderColor: liveOptimalPlan?.dynamicApplied
                ? 'color-mix(in srgb, var(--accent) 30%, var(--border))'
                : 'var(--border)',
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <span
                  className="text-[11px] font-semibold px-2 py-0.5 rounded-md"
                  style={{
                    background: liveOptimalPlan?.dynamicApplied
                      ? 'color-mix(in srgb, var(--accent) 16%, var(--card))'
                      : 'var(--card)',
                    color: 'var(--accent)',
                  }}
                >
                  {liveOptimalPlan?.dynamicApplied ? '가성비 자동 조합' : '현재 적용 조합'}
                </span>
                <span className="text-[13px] font-bold" style={{ color: 'var(--fg)' }}>
                  {effectiveRecipeTitle}
                </span>
                <span className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                  ({effectiveLeadLabel} → {effectiveWorkersLabel})
                </span>
              </div>
              <span
                className="text-[10.5px] px-2 py-0.5 rounded-full font-medium shrink-0"
                style={{ background: 'var(--card)', color: 'var(--muted)' }}
              >
                카본 자동 제외
              </span>
            </div>
            {liveOptimalPlan?.reason && (
              <div className="text-[11.5px] leading-relaxed font-medium" style={{ color: 'var(--fg)' }}>
                {liveOptimalPlan.reason}
              </div>
            )}
            <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--fg-soft)' }}>
              <span style={{ color: 'var(--muted)' }}>자동 우회 체인: </span>
              <span>{effectiveFallbackChain}</span>
            </div>
            {liveOptimalPlan?.leadRecommendation && (
              <div
                className="pt-1 flex items-center justify-between gap-2 flex-wrap text-[11px]"
                style={{ color: 'var(--warn)' }}
              >
                <span>{liveOptimalPlan.leadRecommendation.reason}</span>
                <button
                  type="button"
                  onClick={() =>
                    ctx.workspace.openTab('chat', {
                      adapterId: liveOptimalPlan.leadRecommendation!.adapterId,
                    })
                  }
                  className="px-2 py-0.5 rounded-md font-semibold cursor-pointer hover:opacity-90 shrink-0"
                  style={{
                    background: 'color-mix(in srgb, var(--warn) 16%, var(--card))',
                    color: 'var(--warn)',
                  }}
                >
                  {adapterDisplay(liveOptimalPlan.leadRecommendation.adapterId).label}로 새 채팅
                </button>
              </div>
            )}
            {resolved.warning && (
              <div className="text-[11.5px]" style={{ color: 'var(--warn)' }}>
                {resolved.warning}
              </div>
            )}
          </div>
        </section>

        {/* Section 3: 검증된 우승 레시피 4종 */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
              <Award size={13} />
              <span>검증된 우승 레시피 (카본 제외 · 클릭해 바로 적용)</span>
            </h2>
            {recipePreset !== 'auto' && (
              <button
                type="button"
                onClick={() => onPatchConfig({ recipePreset: 'auto' })}
                className="text-[11.5px] px-2.5 py-1 rounded-lg cursor-pointer hover:bg-[var(--surface)] font-medium"
                style={{ color: 'var(--accent)' }}
              >
                자동 추천으로 복원
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 @[680px]:grid-cols-2 @[1120px]:grid-cols-4 gap-3">
            {VERIFIED_RECIPES.map((card) => {
              const available = card.requiredAdapters.every((id) => installedSet.has(id));
              const isActive =
                isEnabled &&
                mode !== 'solo' &&
                (recipePreset === card.id || (recipePreset === 'auto' && effectiveRecipeId === card.id));

              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => applyRecipeCard(card.id)}
                  className="text-left rounded-2xl border p-3.5 flex flex-col justify-between gap-2.5 cursor-pointer transition-all hover:bg-[var(--surface)]"
                  style={{
                    background: isActive
                      ? 'color-mix(in srgb, var(--accent) 6%, var(--card))'
                      : 'var(--card)',
                    borderColor: isActive ? 'var(--accent)' : 'var(--border)',
                    boxShadow: 'var(--shadow-sm)',
                    opacity: available ? 1 : 0.72,
                  }}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md truncate"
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
                        className="text-[10.5px] font-semibold shrink-0"
                        style={{ color: isActive ? 'var(--accent)' : available ? 'var(--ok)' : 'var(--muted)' }}
                      >
                        {isActive ? '적용 중' : available ? '사용 가능' : 'CLI 필요'}
                      </span>
                    </div>

                    <div className="text-[13.5px] font-bold" style={{ color: 'var(--fg)' }}>
                      {card.title}
                    </div>
                    <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                      {card.subtitle}
                    </div>
                  </div>

                  <div className="space-y-2 pt-1">
                    <div className="flex items-center gap-1.5 flex-wrap text-[10.5px] font-mono">
                      <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] font-semibold" style={{ color: 'var(--fg)' }}>
                        {card.scoreLabel}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-[var(--surface)]" style={{ color: 'var(--fg-soft)' }}>
                        {card.speedLabel}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-[var(--surface)]" style={{ color: 'var(--fg-soft)' }}>
                        순 {card.tokenLabel}
                      </span>
                    </div>
                    <div className="text-[10.5px] truncate" style={{ color: 'var(--muted)' }} title={card.fallbackChain}>
                      우회: {card.fallbackChain}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Section 4: 공식 검증 벤치 스코어카드 (14-Way 순위표 + 2D 파레토 맵 + 문샷 실측) */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
              <FlaskConical size={13} />
              <span>공식 검증 벤치 스코어카드 (내장 데이터 · 쿼타 소모 없음)</span>
            </h2>

            <div
              className="inline-flex items-center rounded-full p-0.5 border text-[11.5px]"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
            >
              {(
                [
                  ['14way', `14-Way 듀얼 심판 (ρ=${OFFICIAL_14WAY_META.spearmanRho})`],
                  ['pareto', '2D 파레토 맵'],
                  ['moonshot', `문샷 4병렬 실측 (${MOONSHOT_MVP_SUMMARY.parallelSpeedup})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setBenchTab(key)}
                  className="px-3 py-1 rounded-full cursor-pointer transition-colors"
                  style={{
                    background: benchTab === key ? 'var(--card)' : 'transparent',
                    color: benchTab === key ? 'var(--fg)' : 'var(--muted)',
                    fontWeight: benchTab === key ? 600 : 400,
                    boxShadow: benchTab === key ? 'var(--shadow-sm)' : undefined,
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div
            className="rounded-2xl border overflow-hidden"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
          >
            {benchTab === '14way' && (
              <div className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                    {OFFICIAL_14WAY_META.measuredAt} 실측 · 심판: {OFFICIAL_14WAY_META.judges}.{' '}
                    {OFFICIAL_14WAY_META.carbonPolicyNote}
                  </div>
                </div>

                {/* Filter + Sort Bar */}
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="inline-flex items-center gap-1 flex-wrap">
                    {(
                      [
                        ['all', `전체 (${OFFICIAL_14WAY_ROWS.length})`],
                        ['recipes', '우승 레시피 (4)'],
                        ['solo', '단독·단일사 비교'],
                      ] as const
                    ).map(([fk, label]) => (
                      <button
                        key={fk}
                        type="button"
                        onClick={() => setBenchFilter(fk)}
                        className="px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer transition-colors"
                        style={{
                          background: benchFilter === fk ? 'var(--surface-active)' : 'var(--bg)',
                          borderColor: benchFilter === fk ? 'var(--border-strong)' : 'var(--border)',
                          color: benchFilter === fk ? 'var(--fg)' : 'var(--muted)',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div
                    className="inline-flex items-center rounded-lg p-0.5 border text-[11px]"
                    style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
                  >
                    {(
                      [
                        ['consensus', '합의순'],
                        ['gemini', '제미나이순'],
                        ['claude', '클로드순'],
                        ['speed', '속도순'],
                        ['tokens', '토큰순'],
                      ] as const
                    ).map(([sk, label]) => (
                      <button
                        key={sk}
                        type="button"
                        onClick={() => setBenchSort(sk)}
                        className="px-2 py-0.5 rounded-md cursor-pointer transition-colors"
                        style={{
                          background: benchSort === sk ? 'var(--card)' : 'transparent',
                          color: benchSort === sk ? 'var(--fg)' : 'var(--muted)',
                          fontWeight: benchSort === sk ? 600 : 400,
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Leaderboard Rows */}
                <div className="space-y-2" data-orchestrator-bench-list="true">
                  {visibleBenchRows.map((row) => {
                    const pct = Math.max(8, Math.min(100, Math.round(((row.consensusScore - 76) / 16) * 100)));
                    const isTop3 = row.rank <= 3;
                    const isRowActive = Boolean(
                      isEnabled && mode !== 'solo' && row.recipeId && effectiveRecipeId === row.recipeId
                    );
                    const delta = row.claudeScore - row.geminiScore;
                    const deltaStr = `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}`;

                    return (
                      <div
                        key={row.id}
                        className="rounded-xl border px-3.5 py-2.5 space-y-1.5 transition-colors"
                        style={{
                          background: isRowActive
                            ? 'color-mix(in srgb, var(--accent) 5%, var(--bg))'
                            : row.excludedFromAuto
                              ? 'var(--surface)'
                              : 'var(--bg)',
                          borderColor: isRowActive ? 'var(--accent)' : 'var(--border)',
                          opacity: row.excludedFromAuto ? 0.68 : 1,
                        }}
                      >
                        <div className="flex items-center justify-between gap-2 text-[12.5px] flex-wrap">
                          <div className="flex items-center gap-2 min-w-0 flex-wrap">
                            <span
                              className="font-mono text-[11.5px] font-bold w-6 shrink-0"
                              style={{ color: isTop3 ? 'var(--accent)' : 'var(--muted)' }}
                            >
                              #{row.rank}
                            </span>
                            <span className="font-semibold" style={{ color: 'var(--fg)' }}>
                              {row.label}
                            </span>
                            <span
                              className="text-[10px] px-1.5 py-[1px] rounded-md font-medium"
                              style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                            >
                              {row.scopeTag}
                            </span>
                            {row.badge && (
                              <span
                                className="text-[10.5px] px-2 py-[1px] rounded-md font-medium shrink-0"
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

                          <div className="flex items-center gap-3 text-[12px] font-mono shrink-0">
                            <span className="font-bold num" style={{ color: isTop3 ? 'var(--fg)' : 'var(--fg-soft)' }}>
                              {row.consensusScore.toFixed(2)}
                            </span>
                            <span className="num" style={{ color: 'var(--muted)' }}>
                              {row.elapsedSec}초
                            </span>
                            <span className="num" style={{ color: 'var(--muted)' }}>
                              {row.netTokensK}k
                            </span>
                            {row.recipeId && (
                              <button
                                type="button"
                                onClick={() => applyRecipeCard(row.recipeId!)}
                                className="px-2 py-0.5 rounded-md text-[10.5px] font-sans font-semibold cursor-pointer transition-colors"
                                style={{
                                  background: isRowActive
                                    ? 'color-mix(in srgb, var(--accent) 16%, var(--surface))'
                                    : 'var(--surface)',
                                  color: isRowActive ? 'var(--accent)' : 'var(--fg-soft)',
                                }}
                              >
                                {isRowActive ? '적용 중' : '적용'}
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="flex-1 h-2 rounded-full overflow-hidden" style={{ background: 'var(--surface)' }}>
                            <div
                              className="h-full rounded-full transition-all"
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
                          <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                            Gem {row.geminiScore.toFixed(1)} · Cld {row.claudeScore.toFixed(1)} ({deltaStr})
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {benchTab === 'pareto' && (
              <div className="p-4">
                <ParetoScatterChart
                  rows={OFFICIAL_14WAY_ROWS}
                  activeRecipeId={isEnabled && mode !== 'solo' ? effectiveRecipeId : ''}
                  onApplyRecipe={applyRecipeCard}
                />
              </div>
            )}

            {benchTab === 'moonshot' && (
              <div className="p-4 space-y-3.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                    {MOONSHOT_MVP_SUMMARY.benchmarkName}
                  </div>
                  <button
                    type="button"
                    disabled={!isEnabled || mode === 'solo'}
                    onClick={() => onPatchConfig({ moonshotBoost: !moonshotBoost })}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-semibold cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{
                      background:
                        moonshotBoost && mode !== 'solo'
                          ? 'color-mix(in srgb, var(--warn) 14%, var(--card))'
                          : 'var(--surface)',
                      borderColor:
                        moonshotBoost && mode !== 'solo'
                          ? 'color-mix(in srgb, var(--warn) 45%, var(--border))'
                          : 'var(--border)',
                      color: moonshotBoost && mode !== 'solo' ? 'var(--warn)' : 'var(--fg-soft)',
                    }}
                  >
                    <Sparkles size={11} />
                    <span>{moonshotBoost && mode !== 'solo' ? '문샷 별동대 켜짐' : '문샷 별동대 켜기'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 @[640px]:grid-cols-3 gap-3">
                  <div className="rounded-xl border p-3.5 space-y-1" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>4병렬 실제 가속</div>
                    <div className="text-[20px] font-bold font-mono" style={{ color: 'var(--accent)' }}>
                      {MOONSHOT_MVP_SUMMARY.parallelSpeedup}
                    </div>
                    <div className="text-[11.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                      {MOONSHOT_MVP_SUMMARY.parallelDetail}
                    </div>
                  </div>
                  <div className="rounded-xl border p-3.5 space-y-1" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>문샷 별동대 성과</div>
                    <div className="text-[20px] font-bold font-mono" style={{ color: 'var(--ok)' }}>
                      -22.18%
                    </div>
                    <div className="text-[11.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                      {MOONSHOT_MVP_SUMMARY.moonshotResult}
                    </div>
                  </div>
                  <div className="rounded-xl border p-3.5 space-y-1" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>오푸스 1패스 감사</div>
                    <div className="text-[20px] font-bold font-mono" style={{ color: 'var(--warn)' }}>
                      버그 3건
                    </div>
                    <div className="text-[11.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                      {MOONSHOT_MVP_SUMMARY.opusAuditResult}
                    </div>
                  </div>
                </div>

                <div
                  className="rounded-xl border px-3.5 py-2.5 text-[12px] leading-relaxed"
                  style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
                >
                  {MOONSHOT_MVP_SUMMARY.recommendedUsage}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Section 5: 실시간 협업 모니터 (위임 태스크 + 역할별 라우팅 & 활성 쿨다운) */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[12px] font-semibold tracking-wide uppercase flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
              <Activity size={13} />
              <span>실시간 위임 태스크 · 역할별 라우팅 · 쿨다운</span>
            </h2>
            <span className="text-[11px] num" style={{ color: 'var(--muted)' }}>
              실행 {activeCount} · 대기 {queuedCount} · 쿨다운 {cooldowns.length}
            </span>
          </div>

          <div className="grid grid-cols-1 @[900px]:grid-cols-12 gap-4">
            {/* Left: Delegated Tasks */}
            <div
              className="@[900px]:col-span-7 rounded-2xl border p-4 flex flex-col gap-3"
              style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12.5px] font-semibold">위임 태스크 로그</div>
                <div
                  className="inline-flex items-center rounded-lg p-0.5 border text-[11px]"
                  style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
                >
                  <button
                    type="button"
                    onClick={() => setTaskFilter('all')}
                    className="px-2 py-0.5 rounded-md cursor-pointer"
                    style={{
                      background: taskFilter === 'all' ? 'var(--card)' : 'transparent',
                      color: taskFilter === 'all' ? 'var(--fg)' : 'var(--muted)',
                      fontWeight: taskFilter === 'all' ? 600 : 400,
                    }}
                  >
                    전체 ({snapshot?.tasks.length ?? 0})
                  </button>
                  <button
                    type="button"
                    onClick={() => setTaskFilter('active')}
                    className="px-2 py-0.5 rounded-md cursor-pointer"
                    style={{
                      background: taskFilter === 'active' ? 'var(--card)' : 'transparent',
                      color: taskFilter === 'active' ? 'var(--fg)' : 'var(--muted)',
                      fontWeight: taskFilter === 'active' ? 600 : 400,
                    }}
                  >
                    진행 중 ({activeCount + queuedCount})
                  </button>
                </div>
              </div>

              {sortedTasks.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed px-4 py-8 text-center space-y-1.5"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <div className="text-[12.5px] font-medium" style={{ color: 'var(--fg-soft)' }}>
                    {taskFilter === 'active'
                      ? '현재 실행 중이거나 대기 중인 위임 태스크가 없습니다'
                      : '최근 실행된 위임 태스크가 없습니다'}
                  </div>
                  <div className="text-[11.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                    채팅 세션에서 <code className="font-mono">delegate_task</code>로 타 모델에 작업을 위임하면
                    워치독 상태·폴백 여부·출력 프리뷰가 실시간으로 표시됩니다.
                  </div>
                </div>
              ) : (
                <div className="space-y-2 max-h-[380px] overflow-y-auto scroll-thin pr-0.5">
                  {sortedTasks.slice(0, 20).map((t) => {
                    const st = TASK_STATUS_META[t.status] || TASK_STATUS_META.running;
                    const ad = adapterDisplay(t.adapterId);
                    const isCancelling = Boolean(cancellingTaskIds[t.taskId]);
                    const provLabel = t.provenance ? PROVENANCE_LABELS[t.provenance] : undefined;

                    return (
                      <div
                        key={t.taskId}
                        className="rounded-xl border p-3 space-y-1.5"
                        style={{
                          background: st.active ? 'var(--bg)' : 'var(--surface)',
                          borderColor: st.active ? 'var(--border-strong)' : 'var(--border)',
                        }}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold"
                                style={{ background: 'var(--surface-active)', color: 'var(--fg-soft)' }}
                              >
                                {ROLE_LABELS[t.role] || t.role}
                              </span>
                              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium">
                                <ProviderIcon adapterId={t.adapterId} size={12} tone="brand" />
                                <span>{ad.label}</span>
                              </span>
                              <span className="text-[11px] font-mono truncate max-w-[160px]" style={{ color: 'var(--muted)' }}>
                                {shortModelLabel(t.model)}
                              </span>
                              {t.depth > 1 && (
                                <span
                                  className="text-[10px] font-mono px-1 rounded"
                                  style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                                >
                                  d{t.depth}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 text-[12.5px] font-medium truncate" style={{ color: 'var(--fg)' }}>
                              {t.title || t.prompt}
                            </div>
                          </div>

                          {st.active && (
                            <button
                              type="button"
                              disabled={isCancelling}
                              onClick={() => onCancelTask(t.taskId)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer shrink-0 transition-opacity hover:opacity-90 disabled:opacity-50"
                              style={{
                                background: 'color-mix(in srgb, var(--danger) 12%, var(--surface))',
                                color: 'var(--danger)',
                              }}
                              title="이 위임 태스크 중단"
                            >
                              <Square size={9} />
                              <span>{isCancelling ? '취소 중' : '취소'}</span>
                            </button>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="inline-flex items-center gap-1 font-medium" style={{ color: st.color }}>
                              {t.status === 'running' && (
                                <span
                                  className="w-1.5 h-1.5 rounded-full animate-pulse"
                                  style={{ background: st.color }}
                                />
                              )}
                              <span>{st.label}</span>
                            </span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1">
                              <Activity size={10} />
                              <span>{WATCHDOG_LABELS[t.watchdogStage] || t.watchdogStage}</span>
                            </span>
                            {typeof t.toolCallCount === 'number' && t.toolCallCount > 0 && (
                              <>
                                <span>·</span>
                                <span className="num">도구 {t.toolCallCount}회</span>
                              </>
                            )}
                            {t.startedAtMs !== null && t.endedAtMs !== null && (
                              <>
                                <span>·</span>
                                <span className="num">
                                  {Math.max(0.1, (t.endedAtMs - t.startedAtMs) / 1000).toFixed(1)}초
                                </span>
                              </>
                            )}
                            {provLabel &&
                              (t.provenance === 'quota_optimized' ||
                                t.provenance === 'quota_fallback' ||
                                t.provenance === 'cooldown_fallback' ||
                                t.provenance === 'direct_pin') && (
                                <>
                                  <span>·</span>
                                  <span
                                    className="px-1.5 py-[1px] rounded text-[10px]"
                                    style={{
                                      background:
                                        t.provenance === 'quota_optimized'
                                          ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))'
                                          : t.provenance === 'direct_pin'
                                            ? 'var(--surface-active)'
                                            : 'color-mix(in srgb, var(--warn) 14%, var(--surface))',
                                      color:
                                        t.provenance === 'quota_optimized'
                                          ? 'var(--accent)'
                                          : t.provenance === 'direct_pin'
                                            ? 'var(--fg-soft)'
                                            : 'var(--warn)',
                                    }}
                                  >
                                    {provLabel}
                                  </span>
                                </>
                              )}
                          </div>
                          <span className="num shrink-0">{fmtAgo(t.startedAtMs || t.createdAtMs) || '방금'}</span>
                        </div>

                        {t.error ? (
                          <div
                            className="rounded-lg px-2.5 py-1.5 text-[11.5px] break-words"
                            style={{
                              background: 'color-mix(in srgb, var(--danger) 8%, var(--card))',
                              color: 'var(--danger)',
                            }}
                          >
                            {t.errorClass ? `[${t.errorClass}] ` : ''}
                            {t.error}
                          </div>
                        ) : t.partialOutputPreview ? (
                          <div
                            className="text-[11.5px] line-clamp-2 break-words"
                            style={{ color: 'var(--fg-soft)' }}
                          >
                            {t.partialOutputPreview}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right: Live Role Routing Preview + Active Cooldowns */}
            <div className="@[900px]:col-span-5 space-y-4">
              {/* Role Routing Preview */}
              <div
                className="rounded-2xl border p-4 space-y-2.5"
                style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <Route size={13} style={{ color: 'var(--accent)' }} />
                    <span>역할별 실시간 라우팅 프리뷰</span>
                  </div>
                  <button
                    type="button"
                    onClick={onRefreshRouting}
                    className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md hover:bg-[var(--surface)] cursor-pointer"
                    style={{ color: 'var(--muted)' }}
                  >
                    <RefreshCw size={10} className={loadingRouting ? 'animate-spin' : ''} />
                    <span>재계산</span>
                  </button>
                </div>

                <div
                  className="rounded-xl border divide-y overflow-hidden"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  {PREVIEW_ROLES.map((role) => {
                    const dec = routingPreviews[role];
                    const selectedAdapter = dec?.selected?.adapterId || roleConfigAdapter(role);
                    const ad = adapterDisplay(selectedAdapter);
                    const prov = dec?.provenance ? PROVENANCE_LABELS[dec.provenance] : undefined;

                    return (
                      <div key={role} className="px-3 py-2 space-y-1" style={{ borderColor: 'var(--border)' }}>
                        <div className="flex items-center justify-between gap-2 text-[12px]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold w-10 text-center shrink-0"
                              style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                            >
                              {ROLE_LABELS[role]}
                            </span>
                            {dec && !dec.ok ? (
                              <span className="text-[11.5px] truncate" style={{ color: 'var(--danger)' }}>
                                {dec.error || '가용 후보 없음'}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                                <ProviderIcon adapterId={selectedAdapter} size={12} tone="brand" />
                                <span className="font-medium shrink-0">{ad.label}</span>
                                {dec?.selected?.model && (
                                  <span className="font-mono text-[10.5px] truncate" style={{ color: 'var(--muted)' }}>
                                    {shortModelLabel(dec.selected.model)}
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                          {prov && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0"
                              style={{
                                background:
                                  dec?.provenance === 'quota_optimized'
                                    ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))'
                                    : 'var(--surface)',
                                color:
                                  dec?.provenance === 'quota_optimized'
                                    ? 'var(--accent)'
                                    : dec?.provenance === 'quota_fallback' ||
                                        dec?.provenance === 'cooldown_fallback'
                                      ? 'var(--warn)'
                                      : 'var(--muted)',
                              }}
                            >
                              {prov}
                            </span>
                          )}
                        </div>
                        {dec?.requiresConfirmation && dec.confirmationReason && (
                          <div className="text-[10.5px] pl-12" style={{ color: 'var(--warn)' }}>
                            확인 필요: {dec.confirmationReason}
                          </div>
                        )}
                        {dec && dec.skippedReasons.length > 0 && (
                          <div className="text-[10.5px] pl-12 truncate" style={{ color: 'var(--muted)' }}>
                            스킵: {dec.skippedReasons.map((s) => `${s.candidate}(${s.reason})`).join(', ')}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Active Cooldowns */}
              <div
                className="rounded-2xl border p-4 space-y-2.5"
                style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-semibold">활성 쿨다운 ({cooldowns.length})</span>
                  {cooldowns.length > 0 && (
                    <button
                      type="button"
                      disabled={clearingCooldownKey !== null}
                      onClick={() => onClearCooldown()}
                      className="text-[11px] px-2 py-0.5 rounded-md hover:bg-[var(--surface)] cursor-pointer disabled:opacity-50 font-medium"
                      style={{ color: 'var(--accent)' }}
                    >
                      전체 해제
                    </button>
                  )}
                </div>

                {cooldowns.length === 0 ? (
                  <div
                    className="rounded-xl border px-3 py-2.5 text-[11.5px]"
                    style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                  >
                    현재 쿨다운에 걸린 프로바이더가 없습니다.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {cooldowns.map((cd: CooldownRecord) => {
                      const key = `${cd.adapterId}::${cd.quotaScope}`;
                      const ad = adapterDisplay(cd.adapterId);
                      const busy = clearingCooldownKey === key || clearingCooldownKey === '*';
                      return (
                        <div
                          key={key}
                          className="rounded-xl border px-3 py-2 flex items-center justify-between gap-2"
                          style={{
                            background: 'color-mix(in srgb, var(--warn) 8%, var(--bg))',
                            borderColor: 'color-mix(in srgb, var(--warn) 30%, var(--border))',
                          }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-[11.5px] font-medium">
                              <AlertTriangle size={11} style={{ color: 'var(--warn)' }} className="shrink-0" />
                              <span>{ad.label}</span>
                              <span className="font-mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
                                ({cd.quotaScope})
                              </span>
                              <span className="num text-[10.5px]" style={{ color: 'var(--warn)' }}>
                                {formatRemainingMs(cd.expiresAtMs)} 남음
                              </span>
                            </div>
                            <div className="text-[10.5px] truncate mt-0.5" style={{ color: 'var(--muted)' }}>
                              {cd.reason}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onClearCooldown(cd.adapterId, cd.quotaScope)}
                            className="px-2 py-1 rounded-lg text-[10.5px] font-medium cursor-pointer shrink-0 hover:bg-[var(--surface)] disabled:opacity-50"
                            style={{ background: 'var(--card)', color: 'var(--fg-soft)', border: '1px solid var(--border)' }}
                          >
                            해제
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Section 6: 고급 설정 (접힘 기본 — 13개 세부 제어 + 실시간 런타임 상태) */}
        <section>
          <div
            className="rounded-2xl border overflow-hidden"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-sm)' }}
          >
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              data-orchestrator-pane-advanced-toggle="true"
              className="w-full px-4 py-3.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--surface)] transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0">
                {advancedOpen ? (
                  <ChevronDown size={14} style={{ color: 'var(--muted)' }} />
                ) : (
                  <ChevronRight size={14} style={{ color: 'var(--muted)' }} />
                )}
                <Wrench size={13} style={{ color: 'var(--muted)' }} />
                <span className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
                  고급 설정
                </span>
                <span className="text-[11.5px] truncate" style={{ color: 'var(--muted)' }}>
                  동시성 슬롯 · 임계치 · 역할별 수동 어댑터 · 런타임 상태 ({ADVANCED_ORCHESTRATOR_SCHEMA.length}개 항목)
                </span>
              </div>
              <span
                className="text-[11px] font-mono px-2.5 py-0.5 rounded-full shrink-0"
                style={{ background: 'var(--surface)', color: snapshot?.mcpListening ? 'var(--ok)' : 'var(--muted)' }}
              >
                {snapshot?.mcpListening && snapshot.mcpPort ? `:${snapshot.mcpPort}` : '대기'}
              </span>
            </button>

            {advancedOpen && (
              <div className="border-t p-4 space-y-4" style={{ borderColor: 'var(--border)' }}>
                {/* 실시간 런타임 상태 바 */}
                <div
                  className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[12px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-4 flex-wrap">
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
                        {activeCount}
                      </strong>
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      대기{' '}
                      <strong className="num" style={{ color: 'var(--fg)' }}>
                        {queuedCount}
                      </strong>
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      쿨다운{' '}
                      <strong
                        className="num"
                        style={{ color: cooldowns.length > 0 ? 'var(--warn)' : 'var(--fg)' }}
                      >
                        {cooldowns.length}
                      </strong>
                    </span>
                    <span style={{ color: 'var(--muted)' }}>
                      브레이크{' '}
                      <strong
                        style={{
                          color: brakeState !== 'closed' ? 'var(--danger)' : 'var(--ok)',
                        }}
                      >
                        {brakeState}
                      </strong>
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {cooldowns.length > 0 && (
                      <button
                        type="button"
                        disabled={clearingCooldownKey !== null}
                        onClick={() => onClearCooldown()}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer hover:bg-[var(--surface)] disabled:opacity-50"
                        style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                      >
                        쿨다운 해제
                      </button>
                    )}
                    {brakeState !== 'closed' && (
                      <button
                        type="button"
                        disabled={resettingBrake}
                        onClick={onResetBrake}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-50"
                        style={{ background: 'var(--danger)', color: '#fff' }}
                      >
                        <RotateCcw size={10} className={resettingBrake ? 'animate-spin' : ''} />
                        <span>브레이크 리셋</span>
                      </button>
                    )}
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
        </section>
      </div>
    </div>
  );
};
