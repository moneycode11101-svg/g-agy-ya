import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Cpu,
  Lock,
  Network,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import { create } from 'zustand';
import {
  PANE_WIDGET_ANCHORS,
  useLayoutStore,
  usePluginConfigStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
  type PaneTabRecord,
} from '../../kernel/client';
import { fmtAgo, shortModelLabel } from '../../utils/formatKo';
import { saveSessionOrchestrationPref } from '../../shared/sessionOrchPrefs';
import { AGY_RPC, type AgyAgentProfile } from '../agent-agy/types';
import { useChatSessionStore } from '../pane-chat/chatStore';
import { ORCHESTRATION_MODE_META } from './benchmarks';
import { AGENT_ORCHESTRATOR_MANIFEST } from './manifest';
import {
  computeGlobalSyncTabPatch,
  countDivergentChatTabs,
  normalizeOrchMode,
  resolveFocusedChatOrchestration,
  type ChatOrchStateShape,
} from './sessionSync';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  type CooldownRecord,
  type OrchestrationMode,
  type OrchestratorCliCheckResult,
  type OrchestratorPluginConfig,
  type OrchestratorRole,
  type OrchestratorStatusSnapshot,
  type OrchestratorTaskRecord,
  type OrchestratorTaskStatus,
  type QuotaHealthState,
  type QuotaHeartbeatStatus,
  type QuotaScopeKey,
  type RouteProvenance,
  type RouteResolutionDecision,
  type WatchdogStage,
} from './types';

const OrchestratorPane = React.lazy(() => import('./OrchestratorPane').then(module => ({ default: module.OrchestratorPane })));
const OrchestratorSettingsPanel = React.lazy(() => import('./SettingsPanel').then(module => ({ default: module.OrchestratorSettingsPanel })));

const PREVIEW_ROLES: readonly OrchestratorRole[] = [
  'planner',
  'coder',
  'reviewer',
  'researcher',
  'fast',
];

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

const MODE_POPOVER_OPTIONS: readonly {
  readonly id: OrchestrationMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'solo', label: '단독', desc: '위임 없음 · 직접 처리' },
  { id: 'efficiency', label: '효율', desc: '독립 범위 분담 · 쿼타 절약' },
  { id: 'performance', label: '성능', desc: '최대 병렬 위임 · 고성능 집중' },
];

function formatProfileShortLabel(profileId?: string): string {
  const id = (profileId || '').trim();
  if (!id || id === 'default') return '';
  if (id.toLowerCase() === 'coordinator') return '코디';
  return id;
}

function formatProfileSubtitle(profile: AgyAgentProfile): string {
  if (profile.id === 'default') return '순정 AGY · 전체 툴';
  if (profile.isCoordinator) return '읽기·위임 전용 · 명령 OFF';
  return profile.description;
}

function formatProfileNoticeLabel(profileId?: string): string {
  const id = (profileId || '').trim();
  return !id || id === 'default' ? '기본' : id;
}

const FOCUS_RING_CLS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]';

const QUOTA_HEALTH_META: Record<QuotaHealthState, { label: string; color: string }> = {
  healthy: { label: '정상', color: 'var(--ok)' },
  warning: { label: '주의', color: 'var(--warn)' },
  danger: { label: '위험', color: 'var(--danger)' },
  depleted: { label: '고갈', color: 'var(--danger)' },
  unknown: { label: '미조회', color: 'var(--muted)' },
};

function adapterMeta(adapterId: string): { label: string; color: string } {
  if (adapterId === 'agent-agy') return { label: '반중력', color: '#3b82f6' };
  if (adapterId === 'agent-claude') return { label: 'Claude', color: '#d97706' };
  if (adapterId === 'agent-codex') return { label: 'Codex', color: '#10b981' };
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

function isStatusSnapshot(val: unknown): val is OrchestratorStatusSnapshot {
  if (!val || typeof val !== 'object') return false;
  const v = val as Record<string, unknown>;
  return Array.isArray(v.tasks) && typeof v.brakeState === 'string';
}

function extractTaskRecord(val: unknown): OrchestratorTaskRecord | null {
  if (!val || typeof val !== 'object') return null;
  const v = val as Record<string, unknown>;
  if (typeof v.taskId === 'string' && typeof v.status === 'string') {
    return v as unknown as OrchestratorTaskRecord;
  }
  if (v.task && typeof v.task === 'object') {
    const inner = v.task as Record<string, unknown>;
    if (typeof inner.taskId === 'string' && typeof inner.status === 'string') {
      return inner as unknown as OrchestratorTaskRecord;
    }
  }
  return null;
}

export interface OrchestratorActivityService {
  getSnapshot(): {
    enabled: boolean;
    mode: OrchestrationMode;
    activeTaskCount: number;
    queuedTaskCount: number;
    tasks: readonly OrchestratorTaskRecord[];
  } | null;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  openOrchestratorPage(): void;
}

interface OrchestratorUiStoreState {
  snapshot: OrchestratorStatusSnapshot | null;
  cliCheck: OrchestratorCliCheckResult | null;
  checkingCli: boolean;
  runningHeartbeat: boolean;
  routingPreviews: Partial<Record<OrchestratorRole, RouteResolutionDecision>>;
  loading: boolean;
  loadingRouting: boolean;
  connectionState: 'connecting' | 'connected' | 'reconnecting';
  cancellingTaskIds: Record<string, boolean>;
  clearingCooldownKey: string | null;
  resettingBrake: boolean;
  lastError: string | null;
  agyProfiles: AgyAgentProfile[];
  pendingFocusPrompts: boolean;

  setSnapshot: (snap: OrchestratorStatusSnapshot) => void;
  setCliCheck: (res: OrchestratorCliCheckResult | null) => void;
  setCheckingCli: (v: boolean) => void;
  setRunningHeartbeat: (v: boolean) => void;
  upsertTask: (task: OrchestratorTaskRecord) => void;
  setRoutingPreviews: (next: Partial<Record<OrchestratorRole, RouteResolutionDecision>>) => void;
  setLoading: (v: boolean) => void;
  setLoadingRouting: (v: boolean) => void;
  setConnectionState: (s: 'connecting' | 'connected' | 'reconnecting') => void;
  setCancellingTask: (taskId: string, v: boolean) => void;
  setClearingCooldownKey: (key: string | null) => void;
  setResettingBrake: (v: boolean) => void;
  setLastError: (err: string | null) => void;
  setAgyProfiles: (profiles: AgyAgentProfile[]) => void;
  setPendingFocusPrompts: (v: boolean) => void;
  reset: () => void;
}

const useOrchestratorUiStore = create<OrchestratorUiStoreState>((set) => ({
  snapshot: null,
  cliCheck: null,
  checkingCli: false,
  runningHeartbeat: false,
  routingPreviews: {},
  loading: false,
  loadingRouting: false,
  connectionState: 'connecting',
  cancellingTaskIds: {},
  clearingCooldownKey: null,
  resettingBrake: false,
  lastError: null,
  agyProfiles: [],
  pendingFocusPrompts: false,

  setSnapshot: (snapshot) => set({ snapshot, lastError: null, connectionState: 'connected' }),
  setCliCheck: (cliCheck) => set({ cliCheck }),
  setCheckingCli: (checkingCli) => set({ checkingCli }),
  setRunningHeartbeat: (runningHeartbeat) => set({ runningHeartbeat }),

  upsertTask: (task) =>
    set((prev) => {
      if (!prev.snapshot) return prev;
      const existingIdx = prev.snapshot.tasks.findIndex((t) => t.taskId === task.taskId);
      const prevTask = existingIdx >= 0 ? prev.snapshot.tasks[existingIdx] : null;
      const nextTasks =
        existingIdx >= 0
          ? prev.snapshot.tasks.map((t, idx) => (idx === existingIdx ? task : t))
          : [task, ...prev.snapshot.tasks].slice(0, 50);

      // Compute delta-accurate counts so large swarms (100+ members) never drift when truncated to 50 rows
      const isRunningOrWaiting = (st?: OrchestratorTaskStatus) => st === 'running' || st === 'awaiting_user';
      const activeDelta =
        (isRunningOrWaiting(task.status) ? 1 : 0) - (isRunningOrWaiting(prevTask?.status) ? 1 : 0);
      const queuedDelta =
        (task.status === 'queued' ? 1 : 0) - (prevTask?.status === 'queued' ? 1 : 0);

      const minVisibleActive = nextTasks.filter((t) => isRunningOrWaiting(t.status)).length;
      const minVisibleQueued = nextTasks.filter((t) => t.status === 'queued').length;
      const activeTaskCount = Math.max(minVisibleActive, prev.snapshot.activeTaskCount + activeDelta);
      const queuedTaskCount = Math.max(minVisibleQueued, prev.snapshot.queuedTaskCount + queuedDelta);

      return {
        connectionState: 'connected',
        lastError: null,
        snapshot: {
          ...prev.snapshot,
          tasks: nextTasks,
          activeTaskCount,
          queuedTaskCount,
          updatedAtMs: Date.now(),
        },
      };
    }),

  setRoutingPreviews: (routingPreviews) => set({ routingPreviews }),
  setLoading: (loading) => set({ loading }),
  setLoadingRouting: (loadingRouting) => set({ loadingRouting }),
  setConnectionState: (connectionState) => set({ connectionState }),
  setCancellingTask: (taskId, v) =>
    set((prev) => {
      const next = { ...prev.cancellingTaskIds };
      if (v) next[taskId] = true;
      else delete next[taskId];
      return { cancellingTaskIds: next };
    }),
  setClearingCooldownKey: (clearingCooldownKey) => set({ clearingCooldownKey }),
  setResettingBrake: (resettingBrake) => set({ resettingBrake }),
  setLastError: (lastError) => set({ lastError }),
  setAgyProfiles: (agyProfiles) => set({ agyProfiles }),
  setPendingFocusPrompts: (pendingFocusPrompts) => set({ pendingFocusPrompts }),
  reset: () =>
    set({
      snapshot: null,
      cliCheck: null,
      checkingCli: false,
      runningHeartbeat: false,
      routingPreviews: {},
      loading: false,
      loadingRouting: false,
      connectionState: 'connecting',
      cancellingTaskIds: {},
      clearingCooldownKey: null,
      resettingBrake: false,
      lastError: null,
      agyProfiles: [],
      pendingFocusPrompts: false,
    }),
}));

/** Opens or focuses the singleton Multi-Model Orchestrator standalone pane (`paneType: 'orchestrator'`). */
export function openOrchestratorPane(opts?: { splitIfMissing?: boolean }): void {
  const layout = useLayoutStore.getState();
  for (const [groupId, group] of Object.entries(layout.groups)) {
    const found = group.tabs.find((t) => t.paneType === 'orchestrator');
    if (found) {
      layout.setActiveTab(groupId, found.id);
      return;
    }
  }
  if (opts?.splitIfMissing) {
    layout.openTab('orchestrator', undefined, { split: 'h', side: 'after' });
  } else {
    layout.openTab('orchestrator');
  }
}

interface OrchestratorActions {
  refreshStatus: () => Promise<void>;
  refreshAgyProfiles: () => Promise<void>;
  refreshRoutingPreviews: (overrideMode?: OrchestrationMode) => Promise<void>;
  runQuotaHeartbeat: (force?: boolean) => Promise<void>;
  cancelTask: (taskId: string) => Promise<void>;
  clearCooldown: (adapterId?: string, quotaScope?: QuotaScopeKey) => Promise<void>;
  resetBrake: () => Promise<void>;
  selectModeForFocusedOrGlobal: (nextMode: OrchestrationMode) => void;
  selectAgentProfileForTab: (
    groupId: string,
    tab: PaneTabRecord,
    profileId: string
  ) => { autoSwitchedToEfficiency: boolean };
  setDefaultAgentProfile: (profileId: string) => Promise<void>;
  openSettings: () => void;
  openStandalonePage: (opts?: { splitIfMissing?: boolean }) => void;
  openPromptsEditor: () => void;
}

const OrchestratorPopoverPanel: React.FC<{
  open: boolean;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  placement: 'down' | 'up';
  onClose: () => void;
  ctx: DeskClientContext<OrchestratorPluginConfig>;
  actions: OrchestratorActions;
  session?: {
    mode: OrchestrationMode;
    moonshot: boolean;
    select: (mode: OrchestrationMode) => void;
    toggle: () => void;
  };
}> = ({ open, anchorRef, placement, onClose, ctx, actions, session }) => {
  const snapshot = useOrchestratorUiStore((s) => s.snapshot);
  const routingPreviews = useOrchestratorUiStore((s) => s.routingPreviews);
  const loading = useOrchestratorUiStore((s) => s.loading);
  const loadingRouting = useOrchestratorUiStore((s) => s.loadingRouting);
  const runningHeartbeat = useOrchestratorUiStore((s) => s.runningHeartbeat);
  const cancellingTaskIds = useOrchestratorUiStore((s) => s.cancellingTaskIds);
  const clearingCooldownKey = useOrchestratorUiStore((s) => s.clearingCooldownKey);
  const resettingBrake = useOrchestratorUiStore((s) => s.resettingBrake);
  const connectionState = useOrchestratorUiStore((s) => s.connectionState);
  const lastError = useOrchestratorUiStore((s) => s.lastError);
  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
  const cfg = ctx.config.useConfig();
  const focusedOrch = resolveFocusedChatOrchestration(groups, focusedGroupId, cfg);

  const [tab, setTab] = useState<'config' | 'tasks' | 'health' | 'routing'>('config');
  const [coords, setCoords] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab('config');
    void actions.refreshStatus();
  }, [open, actions]);

  useEffect(() => {
    if (!open || tab !== 'routing') return;
    void actions.refreshRoutingPreviews(focusedOrch.mode);
  }, [open, tab, focusedOrch.mode, actions]);

  const panelTargetWidth = tab === 'config' ? 288 : 380;

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    const updatePosition = () => {
      const btn = anchorRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const panelWidth = Math.min(panelTargetWidth, window.innerWidth - 24);
      const estimatedMaxHeight = Math.min(520, window.innerHeight - 36);
      const margin = 12;

      let left = placement === 'down' ? rect.right - panelWidth : rect.left;
      if (left + panelWidth > window.innerWidth - margin) {
        left = window.innerWidth - panelWidth - margin;
      }
      if (left < margin) left = margin;

      if (placement === 'down') {
        const top = rect.bottom + 8;
        const maxHeight = Math.max(220, Math.min(estimatedMaxHeight, window.innerHeight - top - margin));
        setCoords({ top, left, maxHeight });
      } else {
        const availableAbove = rect.top - 8 - margin;
        const maxHeight = Math.max(220, Math.min(estimatedMaxHeight, availableAbove));
        const panelHeight = panelRef.current?.offsetHeight || maxHeight;
        const top = Math.max(margin, rect.top - 8 - Math.min(panelHeight, maxHeight));
        setCoords({ top, left, maxHeight });
      }
    };

    updatePosition();
    const raf = requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, anchorRef, placement, tab, panelTargetWidth, snapshot?.tasks.length, snapshot?.cooldowns.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchorRef, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const tasks = snapshot?.tasks ?? [];
  const sortedTasks = [...tasks].sort((a, b) => {
    const aActive = TASK_STATUS_META[a.status]?.active ? 1 : 0;
    const bActive = TASK_STATUS_META[b.status]?.active ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return b.createdAtMs - a.createdAtMs;
  });
  const activeCount = snapshot?.activeTaskCount ?? 0;
  const queuedCount = snapshot?.queuedTaskCount ?? 0;
  const cooldowns = snapshot?.cooldowns ?? [];
  const slots = snapshot?.slots ?? [];
  const quotaStates = snapshot?.quotaStates ?? [];
  const brakeState = snapshot?.brakeState ?? 'closed';
  const hasHealthAlert =
    brakeState !== 'closed' ||
    cooldowns.length > 0 ||
    quotaStates.some((q) => q.state === 'danger' || q.state === 'depleted');

  const activeMode = session?.mode ?? focusedOrch.mode;

  const roleConfigAdapter = (role: OrchestratorRole): string => {
    if (role === 'planner') return String(cfg.plannerAdapter || 'agent-agy');
    if (role === 'coder') return String(cfg.coderAdapter || 'agent-codex');
    if (role === 'reviewer') return String(cfg.reviewerAdapter || 'agent-claude');
    if (role === 'researcher') return String(cfg.researcherAdapter || 'agent-agy');
    if (role === 'fast') return String(cfg.fastAdapter || 'agent-agy');
    return 'agent-agy';
  };

  return createPortal(
    <div
      ref={panelRef}
      data-orchestrator-drawer="true"
      onClick={(e) => e.stopPropagation()}
      className="fixed z-[160] max-w-[calc(100vw-24px)] rounded-2xl border flex flex-col overflow-hidden text-xs"
      style={{
        width: `${panelTargetWidth}px`,
        top: coords ? `${coords.top}px` : '-9999px',
        left: coords ? `${coords.left}px` : '-9999px',
        maxHeight: coords ? `${coords.maxHeight}px` : '520px',
        background: 'var(--card)',
        borderColor: 'var(--border-strong)',
        color: 'var(--fg)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {/* 헤더 */}
      <div
        className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Network size={13} style={{ color: 'var(--fg-soft)' }} className="shrink-0" />
          <span className="font-semibold text-[12.5px] truncate">
            멀티모델 협업
          </span>
          <span
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0"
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
            <span>{snapshot?.mcpListening && snapshot.mcpPort ? `:${snapshot.mcpPort}` : '오프라인'}</span>
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void actions.refreshStatus();
              void actions.refreshAgyProfiles();
            }}
            className={`p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer transition-colors ${FOCUS_RING_CLS}`}
            style={{ color: 'var(--muted)' }}
            title="상태 새로고침"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onClose();
              actions.openSettings();
            }}
            className={`p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer transition-colors ${FOCUS_RING_CLS}`}
            style={{ color: 'var(--muted)' }}
            title="오케스트레이터 설정 열기"
          >
            <Settings2 size={12} />
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
            className={`p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer transition-colors ${FOCUS_RING_CLS}`}
            style={{ color: 'var(--muted)' }}
            title="닫기 (Esc)"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {/* 서킷 브레이크 경고 배너 */}
      {brakeState !== 'closed' && (
        <div
          className="px-3.5 py-2 border-b flex items-center justify-between gap-2 shrink-0"
          style={{
            background: 'color-mix(in srgb, var(--danger) 10%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--danger) 30%, var(--border))',
          }}
        >
          <div className="flex items-start gap-2 min-w-0">
            <ShieldAlert size={14} style={{ color: 'var(--danger)' }} className="shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-[11.5px]" style={{ color: 'var(--danger)' }}>
                {brakeState === 'open' ? '서킷 브레이크 열림' : '서킷 브레이크 복구 프로브 중'}
              </div>
              {snapshot?.brakeReason && (
                <div className="text-[11px] truncate" style={{ color: 'var(--fg-soft)' }}>
                  {snapshot.brakeReason}
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={resettingBrake}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void actions.resetBrake()}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium cursor-pointer shrink-0 disabled:opacity-50 ${FOCUS_RING_CLS}`}
            style={{ background: 'var(--danger)', color: '#fff' }}
          >
            <RotateCcw size={10} className={resettingBrake ? 'animate-spin' : ''} />
            <span>리셋</span>
          </button>
        </div>
      )}

      {/* 컴팩트 탭 바 */}
      <div
        className="px-3 pt-1.5 flex items-center gap-3.5 border-b shrink-0"
        style={{ borderColor: 'var(--border)' }}
      >
        {(
          [
            ['config', '구성'],
            ['tasks', `태스크${activeCount + queuedCount > 0 ? ` ${activeCount + queuedCount}` : ''}`],
            ['health', `슬롯${cooldowns.length > 0 ? ` ${cooldowns.length}` : ''}`],
            ['routing', '라우팅'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setTab(key)}
            className={`pb-1.5 text-[11px] font-medium cursor-pointer transition-colors relative flex items-center gap-1 whitespace-nowrap ${FOCUS_RING_CLS}`}
            style={{
              color: tab === key ? 'var(--fg)' : 'var(--muted)',
              borderBottom: tab === key ? '1.5px solid var(--fg)' : '1.5px solid transparent',
            }}
          >
            <span>{label}</span>
            {key === 'health' && hasHealthAlert && (
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--warn)' }} />
            )}
          </button>
        ))}
      </div>

      {/* 본문 스크롤 */}
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin">
        {(lastError || connectionState === 'reconnecting') && (
          <div className="p-2.5 pb-0">
            <div
              className="rounded-xl border px-3 py-2 text-[11.5px] flex items-center justify-between gap-2"
              style={{
                background: 'color-mix(in srgb, var(--warn) 8%, var(--surface))',
                borderColor: 'color-mix(in srgb, var(--warn) 35%, var(--border))',
                color: 'var(--fg-soft)',
              }}
            >
              <span className="truncate">
                {lastError
                  ? `호스트 재연결 중 (${lastError})`
                  : '호스트 오케스트레이터에 다시 연결하는 중…'}
              </span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void actions.refreshStatus()}
                className={`px-2 py-0.5 rounded-md border text-[11px] font-medium cursor-pointer hover:bg-[var(--card)] shrink-0 ${FOCUS_RING_CLS}`}
                style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
              >
                다시 연결
              </button>
            </div>
          </div>
        )}

        {tab === 'config' && (
          <div className="py-1.5 divide-y divide-[var(--border)]">
            {/* 위임 방식 (Mixdog 2-line rows) */}
            {(session || focusedOrch.focusedTab?.state?.adapterId !== 'agent-pi') && (
              <div className="px-2 pb-1.5">
                <div
                  className="px-2 pt-1 pb-1.5 flex items-center justify-between gap-2 text-[10.5px] font-medium"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>위임 방식</span>
                  <span className="text-[10px]">
                    {session || focusedOrch.focusedChatState ? '이 대화' : '새 채팅 기본'}
                  </span>
                </div>
                <div className="space-y-0.5" role="group" aria-label="위임 방식 선택">
                  {MODE_POPOVER_OPTIONS.map((opt) => {
                    const selected = activeMode === opt.id;
                    const plan = opt.id !== 'solo' ? snapshot?.optimalPlansByMode?.[opt.id] : undefined;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={selected}
                        data-orchestrator-mode={opt.id}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          (session?.select ?? actions.selectModeForFocusedOrGlobal)(opt.id);
                        }}
                        className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2.5 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                        style={{
                          background: selected ? 'var(--surface)' : 'transparent',
                        }}
                        title={
                          plan?.dynamicApplied
                            ? `${plan.recipeTitle} · ${plan.reason}`
                            : ORCHESTRATION_MODE_META[opt.id].tooltip
                        }
                      >
                        <div className="min-w-0">
                          <div
                            className="text-[12.5px] leading-tight"
                            style={{ color: 'var(--fg)', fontWeight: selected ? 600 : 500 }}
                          >
                            {opt.label}
                          </div>
                          <div className="text-[11px] leading-snug mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
                            {opt.desc}
                          </div>
                        </div>
                        <span className="w-4 flex items-center justify-center shrink-0">
                          {selected && <Check size={14} strokeWidth={2.2} style={{ color: 'var(--fg)' }} />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {session && activeMode !== 'solo' && (
                  <button
                    type="button"
                    data-orchestrator-moonshot="true"
                    aria-pressed={session.moonshot}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={session.toggle}
                    className={`mt-1 w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                    title="정석 워커 외 파격 가설 워커를 병렬 투입합니다"
                  >
                    <span className="inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: session.moonshot ? 'var(--accent)' : 'var(--fg-soft)' }}>
                      <Sparkles size={12} />
                      <span>문샷 부스트</span>
                    </span>
                    <span
                      className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium"
                      style={{
                        background: session.moonshot
                          ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))'
                          : 'var(--surface)',
                        color: session.moonshot ? 'var(--accent)' : 'var(--muted)',
                      }}
                    >
                      {session.moonshot ? '켬' : '끔'}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {tab === 'tasks' && (
          <div className="p-3 space-y-2.5">
            {sortedTasks.length === 0 ? (
              <div className="py-6 px-3 text-center space-y-1.5">
                <div className="text-[12.5px] font-medium" style={{ color: 'var(--fg-soft)' }}>
                  진행 중이거나 최근 완료된 위임 태스크가 없습니다
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                  채팅 세션에서 <code className="font-mono">delegate_task</code>로 타 모델(반중력·Claude·Codex)에
                  작업을 위임하면 이곳에서 워치독·슬롯·진행 상태를 실시간으로 확인하고 취소할 수 있습니다.
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {sortedTasks.slice(0, 12).map((t) => {
                  const st = TASK_STATUS_META[t.status] || TASK_STATUS_META.running;
                  const ad = adapterMeta(t.adapterId);
                  const isCancelling = Boolean(cancellingTaskIds[t.taskId]);
                  const provLabel = t.provenance ? PROVENANCE_LABELS[t.provenance] : undefined;
                  return (
                    <div
                      key={t.taskId}
                      className="rounded-xl border p-2.5 space-y-1.5"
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
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium">
                              <ProviderIcon adapterId={t.adapterId} size={12} tone="brand" />
                              <span>{ad.label}</span>
                            </span>
                            <span className="text-[10.5px] font-mono truncate max-w-[130px]" style={{ color: 'var(--muted)' }}>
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
                          <div className="mt-1 text-[12px] font-medium truncate" style={{ color: 'var(--fg)' }}>
                            {t.title || t.prompt}
                          </div>
                        </div>

                        {st.active && (
                          <button
                            type="button"
                            disabled={isCancelling}
                            onClick={() => void actions.cancelTask(t.taskId)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] font-medium cursor-pointer shrink-0 transition-opacity hover:opacity-90 disabled:opacity-50"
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

                      <div className="flex items-center justify-between gap-2 text-[10.5px]" style={{ color: 'var(--muted)' }}>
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
                          {provLabel && (t.provenance === 'quota_fallback' || t.provenance === 'cooldown_fallback' || t.provenance === 'direct_pin') && (
                            <>
                              <span>·</span>
                              <span
                                className="px-1 py-[1px] rounded text-[10px]"
                                style={{
                                  background:
                                    t.provenance === 'direct_pin'
                                      ? 'var(--surface-active)'
                                      : 'color-mix(in srgb, var(--warn) 14%, var(--surface))',
                                  color: t.provenance === 'direct_pin' ? 'var(--fg-soft)' : 'var(--warn)',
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
                          className="rounded-lg px-2 py-1 text-[11px] break-words"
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
                          className="text-[11px] line-clamp-2 break-words"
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
        )}

        {tab === 'health' && (
          <div className="p-3 space-y-3">
            {/* 프로바이더 슬롯 */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                프로바이더 동시성 슬롯 (턴 단위 세마포어)
              </div>
              <div
                className="rounded-xl border divide-y divide-[var(--border)] overflow-hidden"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                {slots.length > 0 ? (
                  slots.map((s) => {
                    const ad = adapterMeta(s.adapterId);
                    const pct = s.limit > 0 ? Math.min(100, Math.round((s.active / s.limit) * 100)) : 0;
                    return (
                      <div
                        key={s.adapterId}
                        className="px-3 py-2 flex items-center gap-2.5"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <span className="inline-flex items-center gap-1.5 w-16 shrink-0 text-[11.5px] font-medium">
                          <ProviderIcon adapterId={s.adapterId} size={12} tone="brand" />
                          <span>{ad.label}</span>
                        </span>
                        <div className="flex-1 track">
                          <div
                            className="track-fill"
                            style={{ width: `${pct}%`, background: ad.color }}
                          />
                        </div>
                        <span className="num text-[11px] font-semibold shrink-0">
                          {s.active}/{s.limit}
                        </span>
                        {s.queued > 0 && (
                          <span
                            className="num text-[10px] px-1.5 py-0.5 rounded-full shrink-0"
                            style={{
                              background: 'color-mix(in srgb, var(--warn) 14%, var(--surface))',
                              color: 'var(--warn)',
                            }}
                          >
                            +{s.queued} 대기
                          </span>
                        )}
                      </div>
                    );
                  })
                ) : (
                  <div className="px-3 py-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                    슬롯 정보를 불러오는 중입니다.
                  </div>
                )}
              </div>
            </div>

            {/* 3사 쿼타 가성비 자동 조합 + 20분 하트비트 */}
            {(() => {
              const plan = snapshot?.optimalPlansByMode?.[focusedOrch.mode] ?? snapshot?.optimalPlan;
              const hb = snapshot?.quotaHeartbeat;
              if (!plan && !hb) return null;
              return (
                <div
                  className="rounded-xl border px-3 py-2 space-y-1.5"
                  style={{
                    background: plan?.dynamicApplied
                      ? 'color-mix(in srgb, var(--accent) 6%, var(--bg))'
                      : 'var(--bg)',
                    borderColor: plan?.dynamicApplied
                      ? 'color-mix(in srgb, var(--accent) 30%, var(--border))'
                      : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md shrink-0"
                        style={{
                          background: plan?.dynamicApplied
                            ? 'color-mix(in srgb, var(--accent) 16%, var(--surface))'
                            : 'var(--surface)',
                          color: plan?.dynamicApplied ? 'var(--accent)' : 'var(--fg-soft)',
                        }}
                      >
                        {plan?.dynamicApplied ? '가성비 자동' : '현재 조합'}
                      </span>
                      <span className="text-[11.5px] font-semibold truncate">
                        {plan?.recipeTitle || '파레토 기본'}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={runningHeartbeat || hb?.running}
                      onClick={() => void actions.runQuotaHeartbeat(true)}
                      className="inline-flex items-center gap-1 text-[10.5px] px-1.5 py-0.5 rounded-md hover:bg-[var(--surface)] cursor-pointer shrink-0 disabled:opacity-50"
                      style={{ color: 'var(--accent)' }}
                      title="LLM 토큰을 쓰지 않고 3사 쿼타를 지금 측정합니다"
                    >
                      <RefreshCw size={10} className={runningHeartbeat || hb?.running ? 'animate-spin' : ''} />
                      <span>측정</span>
                    </button>
                  </div>
                  {plan?.reason && (
                    <div className="text-[10.5px] leading-snug" style={{ color: 'var(--muted)' }}>
                      {plan.reason}
                    </div>
                  )}
                  {hb && (
                    <div className="text-[10px] flex items-center justify-between gap-2" style={{ color: 'var(--muted)' }}>
                      <span>
                        {hb.enabled
                          ? `경량 하트비트 ${Math.round(hb.intervalMs / 60_000)}분 주기`
                          : '자동 하트비트 꺼짐'}
                      </span>
                      <span className="num">
                        {hb.lastRunAtMs ? `${fmtAgo(hb.lastRunAtMs) || '방금'} 측정` : '측정 대기'}
                      </span>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* 쿼타 헬스 */}
            {quotaStates.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                  쿼타 풀 상태 (70% 주의 · 85% 위험)
                </div>
                <div
                  className="rounded-xl border divide-y divide-[var(--border)] overflow-hidden"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  {quotaStates.map((q) => {
                    const ad = adapterMeta(q.adapterId);
                    const hm = QUOTA_HEALTH_META[q.state] || QUOTA_HEALTH_META.unknown;
                    return (
                      <div
                        key={`${q.adapterId}:${q.quotaScope}`}
                        className="px-3 py-2 flex items-center justify-between gap-2 text-[11.5px]"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <ProviderIcon adapterId={q.adapterId} size={12} tone="brand" />
                          <span className="font-medium">{ad.label}</span>
                          <span className="font-mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
                            {q.quotaScope}
                          </span>
                          {q.weeklyAbundanceRatio != null && q.weeklyAbundanceRatio >= 1.5 && (
                            <span
                              className="text-[9.5px] px-1 py-[1px] rounded font-semibold num shrink-0"
                              style={{
                                background: 'color-mix(in srgb, var(--ok) 14%, var(--surface))',
                                color: 'var(--ok)',
                              }}
                            >
                              {q.weeklyAbundanceRatio.toFixed(1)}× 잉여
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {q.maxUsedPct != null && (
                            <span className="num text-[11px]" style={{ color: 'var(--fg-soft)' }}>
                              {Math.round(q.maxUsedPct)}%
                            </span>
                          )}
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold"
                            style={{
                              background: 'var(--surface)',
                              color: hm.color,
                            }}
                          >
                            {hm.label}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 활성 쿨다운 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                  활성 쿨다운 ({cooldowns.length})
                </span>
                {cooldowns.length > 0 && (
                  <button
                    type="button"
                    disabled={clearingCooldownKey !== null}
                    onClick={() => void actions.clearCooldown()}
                    className="text-[11px] px-2 py-0.5 rounded-md hover:bg-[var(--surface)] cursor-pointer disabled:opacity-50"
                    style={{ color: 'var(--accent)' }}
                  >
                    전체 해제
                  </button>
                )}
              </div>
              {cooldowns.length === 0 ? (
                <div
                  className="rounded-xl border px-3 py-2 text-[11px]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                >
                  현재 쿨다운에 걸린 프로바이더가 없습니다.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {cooldowns.map((cd: CooldownRecord) => {
                    const key = `${cd.adapterId}::${cd.quotaScope}`;
                    const ad = adapterMeta(cd.adapterId);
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
                          onClick={() => void actions.clearCooldown(cd.adapterId, cd.quotaScope)}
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
        )}

        {tab === 'routing' && (
          <div className="p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                역할별 실시간 라우팅 프리뷰 ({ORCHESTRATION_MODE_META[focusedOrch.mode].label})
              </span>
              <button
                type="button"
                onClick={() => void actions.refreshRoutingPreviews(focusedOrch.mode)}
                className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-md hover:bg-[var(--surface)] cursor-pointer"
                style={{ color: 'var(--muted)' }}
              >
                <RefreshCw size={10} className={loadingRouting ? 'animate-spin' : ''} />
                <span>재계산</span>
              </button>
            </div>
            <div
              className="rounded-xl border divide-y divide-[var(--border)] overflow-hidden"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {PREVIEW_ROLES.map((role) => {
                const dec = routingPreviews[role];
                const fallbackAdapter = roleConfigAdapter(role);
                const selectedAdapter = dec?.selected?.adapterId || fallbackAdapter;
                const ad = adapterMeta(selectedAdapter);
                const prov = dec?.provenance ? PROVENANCE_LABELS[dec.provenance] : undefined;
                return (
                  <div
                    key={role}
                    className="px-3 py-2 space-y-1"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold w-10 text-center shrink-0"
                          style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                        >
                          {ROLE_LABELS[role]}
                        </span>
                        {dec && !dec.ok ? (
                          <span className="text-[11px] truncate" style={{ color: 'var(--danger)' }}>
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
                      <div className="text-[10px] pl-12 truncate" style={{ color: 'var(--muted)' }}>
                        스킵: {dec.skippedReasons.map((s) => `${s.candidate}(${s.reason})`).join(', ')}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 푸터 */}
      <div
        className="px-3 py-2 border-t flex items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
      >
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onClose();
            actions.openStandalonePage({ splitIfMissing: false });
          }}
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-medium hover:bg-[var(--card)] cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING_CLS}`}
          style={{ color: 'var(--fg-soft)' }}
        >
          <span>전체 협업 보드</span>
          <ArrowUpRight size={11} />
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onClose();
            actions.openPromptsEditor();
          }}
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-medium hover:bg-[var(--card)] cursor-pointer whitespace-nowrap shrink-0 ${FOCUS_RING_CLS}`}
          style={{ color: 'var(--accent)' }}
        >
          <span>지침 편집</span>
          <ArrowUpRight size={11} />
        </button>
      </div>
    </div>,
    document.body
  );
};

export const agentOrchestratorClientPlugin: ClientPluginModule<OrchestratorPluginConfig> = {
  activate(ctx: DeskClientContext<OrchestratorPluginConfig>) {
    const store = useOrchestratorUiStore;

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let activityRevision = 0;
    let inFlightRefresh: Promise<void> | null = null;

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const delayMs = Math.min(15_000, 1_000 * Math.pow(2, Math.min(4, reconnectAttempt)));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) {
          void refreshStatus();
        }
      }, delayMs);
    };

    const refreshStatus = async () => {
      if (inFlightRefresh) return inFlightRefresh;
      const revision = activityRevision;
      const run = (async () => {
        store.getState().setLoading(true);
        try {
          const snap = await ctx.rpc.invoke<OrchestratorStatusSnapshot>(ORCHESTRATOR_RPC.STATUS_GET);
          if (disposed || revision !== activityRevision) return;
          if (isStatusSnapshot(snap)) {
            reconnectAttempt = 0;
            clearReconnectTimer();
            store.getState().setSnapshot(snap);
          }
        } catch (err) {
          if (disposed || revision !== activityRevision) return;
          store.getState().setConnectionState('reconnecting');
          store.getState().setLastError(err instanceof Error ? err.message : String(err));
          scheduleReconnect();
        } finally {
          if (!disposed) {
            store.getState().setLoading(false);
          }
          inFlightRefresh = null;
          // A task delta before the first snapshot has no base to update.
          if (!disposed && revision !== activityRevision && !store.getState().snapshot) {
            void refreshStatus();
          }
        }
      })();
      inFlightRefresh = run;
      return run;
    };

    const refreshRoutingPreviews = async (overrideMode?: OrchestrationMode) => {
      store.getState().setLoadingRouting(true);
      try {
        const layout = useLayoutStore.getState();
        const resolved = resolveFocusedChatOrchestration(
          layout.groups,
          layout.focusedGroupId,
          ctx.config.get()
        );
        const effectiveMode = overrideMode ?? resolved.mode;
        const results = await Promise.allSettled(
          PREVIEW_ROLES.map(async (role) => {
            const dec = await ctx.rpc.invoke<RouteResolutionDecision>(
              ORCHESTRATOR_RPC.ROUTING_PREVIEW,
              { role, orchestrationMode: effectiveMode }
            );
            return [role, dec] as const;
          })
        );
        const next: Partial<Record<OrchestratorRole, RouteResolutionDecision>> = {};
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value[1]) {
            next[r.value[0]] = r.value[1];
          }
        }
        store.getState().setRoutingPreviews(next);
      } catch {
        // ignore if host disabled
      } finally {
        store.getState().setLoadingRouting(false);
      }
    };

    const cancelTask = async (taskId: string) => {
      store.getState().setCancellingTask(taskId, true);
      try {
        const res = await ctx.rpc.invoke<{ ok: boolean; error?: string }>(
          ORCHESTRATOR_RPC.TASKS_CANCEL,
          { taskId, reason: '사용자 취소' }
        );
        if (res && !res.ok && res.error) {
          ctx.ui.toast(`태스크 취소 실패: ${res.error}`, 'warn');
        }
        await refreshStatus();
      } catch (err) {
        ctx.ui.toast(
          `태스크 취소 오류: ${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      } finally {
        store.getState().setCancellingTask(taskId, false);
      }
    };

    const clearCooldown = async (adapterId?: string, quotaScope?: QuotaScopeKey) => {
      const key = adapterId ? `${adapterId}::${quotaScope || '*'}` : '*';
      store.getState().setClearingCooldownKey(key);
      try {
        await ctx.rpc.invoke(
          ORCHESTRATOR_RPC.COOLDOWNS_CLEAR,
          adapterId ? { adapterId, ...(quotaScope ? { quotaScope } : {}) } : {}
        );
        await refreshStatus();
      } catch (err) {
        ctx.ui.toast(
          `쿨다운 해제 실패: ${err instanceof Error ? err.message : String(err)}`,
          'warn'
        );
      } finally {
        store.getState().setClearingCooldownKey(null);
      }
    };

    const resetBrake = async () => {
      store.getState().setResettingBrake(true);
      try {
        await ctx.rpc.invoke(ORCHESTRATOR_RPC.BRAKE_RESET, {});
        await refreshStatus();
      } catch (err) {
        ctx.ui.toast(
          `서킷 브레이크 리셋 실패: ${err instanceof Error ? err.message : String(err)}`,
          'warn'
        );
      } finally {
        store.getState().setResettingBrake(false);
      }
    };

    const checkCliConnections = async () => {
      store.getState().setCheckingCli(true);
      try {
        const res = await ctx.rpc.invoke<OrchestratorCliCheckResult>(ORCHESTRATOR_RPC.CLI_CHECK);
        if (res && Array.isArray(res.adapters)) {
          store.getState().setCliCheck(res);
          const connected = res.installedIds.length;
          ctx.ui.toast(`CLI 연결 확인 완료 (${connected}개 연결됨 · ${(res.durationMs / 1000).toFixed(1)}초)`, 'info');
        }
        await refreshStatus();
      } catch (err) {
        ctx.ui.toast(
          `CLI 연결 확인 실패: ${err instanceof Error ? err.message : String(err)}`,
          'warn'
        );
      } finally {
        store.getState().setCheckingCli(false);
      }
    };

    const runQuotaHeartbeat = async (force = true) => {
      store.getState().setRunningHeartbeat(true);
      try {
        const res = await ctx.rpc.invoke<QuotaHeartbeatStatus>(
          ORCHESTRATOR_RPC.QUOTA_HEARTBEAT_RUN,
          { force }
        );
        await refreshStatus();
        await refreshRoutingPreviews();
        if (res && force) {
          const sec = res.lastDurationMs != null ? `${(res.lastDurationMs / 1000).toFixed(1)}초` : '';
          ctx.ui.toast(`3사 쿼타 경량 측정 완료${sec ? ` (${sec})` : ''} · 최적 가성비 조합 갱신`, 'info');
        }
      } catch (err) {
        ctx.ui.toast(
          `3사 쿼타 측정 실패: ${err instanceof Error ? err.message : String(err)}`,
          'warn'
        );
      } finally {
        store.getState().setRunningHeartbeat(false);
      }
    };

    const syncTabsWithGlobalMode = (opts: {
      prevGlobalMode: OrchestrationMode;
      prevGlobalMoonshot: boolean;
      nextMode?: OrchestrationMode;
      nextMoonshot?: boolean;
      forceAll?: boolean;
    }): number => {
      const layout = useLayoutStore.getState();
      let syncedCount = 0;
      for (const [grpId, grp] of Object.entries(layout.groups)) {
        for (const tab of grp.tabs) {
          if (tab.paneType !== 'chat') continue;
          const st = (tab.state || {}) as ChatOrchStateShape;
          const { patch: tabPatch, nextTabMode, nextTabMoonshot } = computeGlobalSyncTabPatch(
            st,
            opts
          );

          if (Object.keys(tabPatch).length > 0) {
            layout.updateTabState(grpId, tab.id, tabPatch);
            syncedCount += 1;
            if (typeof st.sessionId === 'string' && st.sessionId) {
              void ctx.rpc
                .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
                  tabSessionId: st.sessionId,
                  orchestrationMode: nextTabMode,
                  moonshotBoost: nextTabMoonshot,
                })
                .catch(() => {});
            }
            const convId = st.externalSessionId || st.agyConversationId;
            if (convId && (opts.forceAll || st.orchestrationModePinned || st.moonshotBoostPinned)) {
              saveSessionOrchestrationPref(convId, {
                orchestrationMode: nextTabMode,
                moonshotBoost: nextTabMoonshot,
              });
            }
          }
        }
      }
      return syncedCount;
    };

    const syncWorkspaceTabsToHost = () => {
      const layout = useLayoutStore.getState();
      const curCfg = ctx.config.get();
      const fallbackMode = normalizeOrchMode(curCfg.orchestrationMode, 'efficiency');
      const fallbackMoonshot = Boolean(curCfg.moonshotBoost);
      for (const grp of Object.values(layout.groups)) {
        for (const tab of grp.tabs) {
          if (tab.paneType !== 'chat') continue;
          const st = (tab.state || {}) as ChatOrchStateShape;
          if (typeof st.sessionId !== 'string' || !st.sessionId) continue;
          const hasExplicitTabSetting =
            st.orchestrationMode === 'solo' ||
            st.orchestrationMode === 'efficiency' ||
            st.orchestrationMode === 'performance' ||
            typeof st.moonshotBoost === 'boolean';
          if (!hasExplicitTabSetting) continue;
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId: st.sessionId,
              orchestrationMode: normalizeOrchMode(st.orchestrationMode, fallbackMode),
              moonshotBoost:
                typeof st.moonshotBoost === 'boolean' ? st.moonshotBoost : fallbackMoonshot,
            })
            .catch(() => {});
        }
      }
    };

    const handlePatchConfig = (patch: Partial<OrchestratorPluginConfig>) => {
      const prevCfg = ctx.config.get();
      const prevGlobalMode = normalizeOrchMode(prevCfg.orchestrationMode, 'efficiency');
      const prevGlobalMoonshot = Boolean(prevCfg.moonshotBoost);
      const nextMode =
        patch.orchestrationMode !== undefined
          ? normalizeOrchMode(patch.orchestrationMode, prevGlobalMode)
          : undefined;
      const nextMoonshot =
        typeof patch.moonshotBoost === 'boolean' ? patch.moonshotBoost : undefined;

      void ctx.config.set(patch);

      if (nextMode !== undefined || typeof nextMoonshot === 'boolean') {
        syncTabsWithGlobalMode({
          prevGlobalMode,
          prevGlobalMoonshot,
          nextMode,
          nextMoonshot,
          forceAll: false,
        });
      }
    };

    const handleApplyModeToAllChats = () => {
      const curCfg = ctx.config.get();
      const globalMode = normalizeOrchMode(curCfg.orchestrationMode, 'efficiency');
      const globalMoonshot = Boolean(curCfg.moonshotBoost);
      const count = syncTabsWithGlobalMode({
        prevGlobalMode: globalMode,
        prevGlobalMoonshot: globalMoonshot,
        nextMode: globalMode,
        nextMoonshot: globalMoonshot,
        forceAll: true,
      });
      if (count > 0) {
        ctx.ui.toast(
          `열린 채팅 ${count}개에 ${ORCHESTRATION_MODE_META[globalMode].label} 모드를 적용했습니다.`,
          'info'
        );
      }
    };

    const refreshAgyProfiles = async () => {
      try {
        const profiles = await ctx.rpc.invoke<AgyAgentProfile[]>(AGY_RPC.AGENTS_LIST);
        if (!disposed && Array.isArray(profiles)) {
          store.getState().setAgyProfiles(profiles);
        }
      } catch {
        // agent-agy disabled or unavailable
      }
    };

    const setDefaultAgentProfile = async (profileId: string) => {
      try {
        const res = await ctx.rpc.invoke<{ ok: boolean; defaultAgentProfile: string }>(
          AGY_RPC.AGENTS_SET_DEFAULT,
          { agentProfile: profileId }
        );
        const nextId = res?.defaultAgentProfile || 'default';
        const prevAgyCfg = usePluginConfigStore.getState().configsByPlugin['agent-agy'] || {};
        usePluginConfigStore.getState().setPluginConfig('agent-agy', {
          ...prevAgyCfg,
          defaultAgentProfile: nextId,
        });
        ctx.ui.toast(
          `새 AGY 채팅 기본 프로필: ${formatProfileNoticeLabel(nextId)}`,
          'info'
        );
      } catch (err) {
        ctx.ui.toast(
          `기본 프로필 변경 실패: ${err instanceof Error ? err.message : String(err)}`,
          'warn'
        );
      }
    };

    const selectAgentProfileForTab = (
      groupId: string,
      tab: PaneTabRecord,
      profileId: string
    ): { autoSwitchedToEfficiency: boolean } => {
      const layout = useLayoutStore.getState();
      const tabState = (tab.state || {}) as {
        sessionId?: string;
        externalSessionId?: string | null;
        agyConversationId?: string | null;
        orchestrationMode?: OrchestrationMode;
        moonshotBoost?: boolean;
        agentProfile?: string;
      };
      const curCfg = ctx.config.get();
      const globalMode = normalizeOrchMode(curCfg.orchestrationMode, 'efficiency');
      const prevMode = normalizeOrchMode(tabState.orchestrationMode, globalMode);
      const rawMoonshot =
        typeof tabState.moonshotBoost === 'boolean'
          ? tabState.moonshotBoost
          : Boolean(curCfg.moonshotBoost);
      const agyDefault =
        typeof usePluginConfigStore.getState().configsByPlugin['agent-agy']?.defaultAgentProfile ===
        'string'
          ? (usePluginConfigStore.getState().configsByPlugin['agent-agy']!.defaultAgentProfile as string)
          : 'default';
      const prevProfile = tabState.agentProfile || agyDefault || 'default';
      const nextProfile = !profileId || profileId === 'default' ? 'default' : profileId;
      const profileObj = store.getState().agyProfiles.find((p) => p.id === nextProfile);
      const autoSwitchedToEfficiency = Boolean(profileObj?.isCoordinator && prevMode === 'solo');
      const nextMode: OrchestrationMode = autoSwitchedToEfficiency ? 'efficiency' : prevMode;

      layout.updateTabState(groupId, tab.id, {
        agentProfile: nextProfile === 'default' ? undefined : nextProfile,
        ...(autoSwitchedToEfficiency
          ? { orchestrationMode: 'efficiency', orchestrationModePinned: true }
          : {}),
      });

      const sid = typeof tabState.sessionId === 'string' ? tabState.sessionId : '';
      if (autoSwitchedToEfficiency) {
        if (sid) {
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId: sid,
              orchestrationMode: 'efficiency',
              moonshotBoost: rawMoonshot,
            })
            .catch(() => {});
        }
        const convId = tabState.externalSessionId || tabState.agyConversationId;
        if (convId) {
          saveSessionOrchestrationPref(convId, {
            orchestrationMode: 'efficiency',
            moonshotBoost: rawMoonshot,
          });
        }
      }

      if (sid && prevProfile !== nextProfile) {
        useChatSessionStore
          .getState()
          .appendLocalNotice(
            sid,
            `에이전트 전환  ${formatProfileNoticeLabel(prevProfile)} → ${formatProfileNoticeLabel(nextProfile)}`
          );
      }
      if (sid && autoSwitchedToEfficiency && prevMode !== nextMode) {
        useChatSessionStore
          .getState()
          .appendLocalNotice(
            sid,
            `위임 방식 변경  ${ORCHESTRATION_MODE_META[prevMode].label} → ${ORCHESTRATION_MODE_META[nextMode].label} (오케 자동 연결)`
          );
      }
      return { autoSwitchedToEfficiency };
    };

    const selectModeForFocusedOrGlobal = (nextMode: OrchestrationMode) => {
      const layout = useLayoutStore.getState();
      const resolved = resolveFocusedChatOrchestration(
        layout.groups,
        layout.focusedGroupId,
        ctx.config.get()
      );
      if (resolved.focusedTab && resolved.focusedChatState) {
        const prevMode = resolved.mode;
        layout.updateTabState(resolved.focusedGroupId, resolved.focusedTab.id, {
          orchestrationMode: nextMode,
          orchestrationModePinned: true,
        });
        const sid =
          typeof resolved.focusedChatState.sessionId === 'string'
            ? resolved.focusedChatState.sessionId
            : '';
        if (sid) {
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId: sid,
              orchestrationMode: nextMode,
              moonshotBoost: resolved.rawMoonshot,
            })
            .catch(() => {});
          if (prevMode !== nextMode) {
            useChatSessionStore
              .getState()
              .appendLocalNotice(
                sid,
                `위임 방식 변경  ${ORCHESTRATION_MODE_META[prevMode].label} → ${ORCHESTRATION_MODE_META[nextMode].label}`
              );
          }
        }
        const convId =
          resolved.focusedChatState.externalSessionId ||
          resolved.focusedChatState.agyConversationId;
        if (convId) {
          saveSessionOrchestrationPref(convId, {
            orchestrationMode: nextMode,
            moonshotBoost: resolved.rawMoonshot,
          });
        }
        return;
      }
      handlePatchConfig({ enabled: true, orchestrationMode: nextMode, recipePreset: 'auto' });
    };

    const actions: OrchestratorActions = {
      refreshStatus,
      refreshAgyProfiles,
      refreshRoutingPreviews,
      runQuotaHeartbeat,
      cancelTask,
      clearCooldown,
      resetBrake,
      selectModeForFocusedOrGlobal,
      selectAgentProfileForTab,
      setDefaultAgentProfile,
      openSettings: () => {
        void ctx.commands.execute('settings:open', 'agent-orchestrator-settings');
      },
      openStandalonePage: (opts) => {
        openOrchestratorPane(opts);
      },
      openPromptsEditor: () => {
        store.getState().setPendingFocusPrompts(true);
        openOrchestratorPane({ splitIfMissing: false });
      },
    };
    const handleCheckCli = () => {
      void checkCliConnections();
    };
    const handleRunQuotaHeartbeat = () => {
      void runQuotaHeartbeat(true);
    };
    const handleRefreshStatus = () => {
      void refreshStatus();
    };
    const handleRefreshRouting = () => {
      const globalMode = normalizeOrchMode(ctx.config.get().orchestrationMode, 'efficiency');
      void refreshRoutingPreviews(globalMode);
    };
    const handleCancelTask = (taskId: string) => {
      void cancelTask(taskId);
    };
    const handleClearCooldown = (adapterId?: string, quotaScope?: QuotaScopeKey) => {
      void clearCooldown(adapterId, quotaScope);
    };
    const handleResetBrake = () => {
      void resetBrake();
    };
    const handleOpenStandaloneFromSettings = () => {
      void ctx.commands.execute('settings:close').catch(() => {});
      openOrchestratorPane({ splitIfMissing: false });
    };

    // Keep snapshot identity stable across unrelated UI store updates.
    let source: OrchestratorStatusSnapshot | null = null;
    let activity: ReturnType<OrchestratorActivityService['getSnapshot']> = null;
    ctx.services.provide<OrchestratorActivityService>('orchestrator:activity', {
      getSnapshot() {
        const snap = store.getState().snapshot;
        if (source !== snap) {
          source = snap;
          activity = snap && {
            enabled: snap.enabled,
            mode: normalizeOrchMode(snap.orchestrationMode, ctx.config.get().orchestrationMode),
            activeTaskCount: snap.activeTaskCount,
            queuedTaskCount: snap.queuedTaskCount,
            tasks: snap.tasks,
          };
        }
        return activity;
      },
      subscribe: (listener) => store.subscribe((next, prev) => {
        if (next.snapshot !== prev.snapshot) listener();
      }),
      refresh: refreshStatus,
      openOrchestratorPage: () => openOrchestratorPane({ splitIfMissing: false }),
    });

    // Initial snapshot load & real-time bus subscriptions (cleaned up automatically via ctx.scope)
    void refreshStatus();
    void refreshAgyProfiles();

    let didSyncHydratedWorkspace = false;
    if (useLayoutStore.getState().bootPhase === 'hydrated') {
      didSyncHydratedWorkspace = true;
      syncWorkspaceTabsToHost();
    }
    const unsubLayoutHydration = useLayoutStore.subscribe((state) => {
      if (!didSyncHydratedWorkspace && state.bootPhase === 'hydrated') {
        didSyncHydratedWorkspace = true;
        syncWorkspaceTabsToHost();
      }
    });

    ctx.bus.subscribe<OrchestratorStatusSnapshot>(ORCHESTRATOR_BUS.STATE_UPDATED, (env) => {
      if (isStatusSnapshot(env.payload)) {
        activityRevision++;
        reconnectAttempt = 0;
        clearReconnectTimer();
        store.getState().setSnapshot(env.payload);
      }
    });

    ctx.bus.subscribe<unknown>(ORCHESTRATOR_BUS.TASK_UPDATED, (env) => {
      const p = env.payload;
      if (isStatusSnapshot(p)) {
        activityRevision++;
        reconnectAttempt = 0;
        clearReconnectTimer();
        store.getState().setSnapshot(p);
        return;
      }
      const task = extractTaskRecord(p);
      if (task) {
        activityRevision++;
        reconnectAttempt = 0;
        clearReconnectTimer();
        if (store.getState().snapshot) {
          store.getState().upsertTask(task);
        } else {
          void refreshStatus();
        }
      }
    });

    ctx.bus.subscribe<{ reason?: string; message?: string }>(
      ORCHESTRATOR_BUS.RESERVE_CONFIRM_REQUIRED,
      (env) => {
        const msg = env.payload?.reason || env.payload?.message;
        if (msg) {
          ctx.ui.toast(`쿼타 폴백 확인 필요: ${msg}`, 'warn');
        }
      }
    );

    ctx.config.onChange(() => {
      void refreshStatus();
    });

    ctx.scope.onDispose(() => {
      disposed = true;
      unsubLayoutHydration();
      clearReconnectTimer();
      store.getState().reset();
    }, 'agent-orchestrator:ui-store-reset');

    // 1. 상단 타이틀바 상태 칩 (`titlebar.actions` 우측 — 토큰 밴드 옆 경량 칩)
    const OrchestratorTitlebarChip: React.FC = () => {
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const groups = useLayoutStore((s) => s.groups);
      const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
      const cfg = ctx.config.useConfig();
      const [open, setOpen] = useState(false);
      const btnRef = useRef<HTMLButtonElement | null>(null);

      const { focusedChatState, globalMode, mode, moonshotBoost } = resolveFocusedChatOrchestration(
        groups,
        focusedGroupId,
        cfg
      );
      const active = snapshot?.activeTaskCount ?? 0;
      const queued = snapshot?.queuedTaskCount ?? 0;
      const cooldownCount = snapshot?.cooldowns.length ?? 0;
      const brakeOpen = snapshot != null && snapshot.brakeState !== 'closed';
      const isEnabled = cfg.enabled !== false && (snapshot ? snapshot.enabled : true);
      const busy = active > 0 || queued > 0;
      const hasAlert = brakeOpen || cooldownCount > 0;
      if (!busy && !hasAlert && !open) return null;

      return (
        <>
          <button
            ref={btnRef}
            type="button"
            data-orchestrator-chip="true"
            onClick={() => setOpen((v) => !v)}
            className="relative inline-flex items-center gap-1.5 h-7 px-2 rounded-md text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)] app-no-drag"
            style={{
              background: open
                ? 'var(--surface-active)'
                : brakeOpen
                  ? 'color-mix(in srgb, var(--danger) 12%, transparent)'
                  : cooldownCount > 0
                    ? 'color-mix(in srgb, var(--warn) 12%, transparent)'
                    : busy
                      ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                      : undefined,
              color: brakeOpen
                ? 'var(--danger)'
                : cooldownCount > 0
                  ? 'var(--warn)'
                  : busy
                    ? 'var(--accent)'
                    : 'var(--muted)',
            }}
            title={
              brakeOpen
                ? '멀티모델 협업 — 서킷 브레이크 활성 (클릭해 상세 보기)'
                : cooldownCount > 0
                  ? `멀티모델 협업 — 쿨다운 ${cooldownCount}건 (클릭해 상세 보기)`
                  : busy
                    ? `멀티모델 협업 — 워커 ${active}개 실행 중${queued > 0 ? ` · ${queued}개 대기` : ''}`
                    : focusedChatState
                      ? `현재 세션 협업 모드: ${ORCHESTRATION_MODE_META[mode].label}${moonshotBoost ? ' (+문샷)' : ''} · 새 채팅 기본: ${ORCHESTRATION_MODE_META[globalMode].label} (${isEnabled && snapshot?.mcpListening ? '활성' : '대기'})`
                      : `멀티모델 협업 기본값 · ${ORCHESTRATION_MODE_META[mode].label} 모드${moonshotBoost ? ' (+문샷)' : ''} (${isEnabled && snapshot?.mcpListening ? '활성' : '대기'})`
            }
          >
            <Network size={14} className="shrink-0" />
            {brakeOpen ? (
              <span>브레이크</span>
            ) : cooldownCount > 0 ? (
              <span className="num">쿨다운 {cooldownCount}</span>
            ) : busy ? (
              <>
                <span
                  className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
                  style={{ background: 'var(--accent)' }}
                />
                <span className="num">워커 {active + queued}</span>
              </>
            ) : (
              <>
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{
                    background:
                      mode === 'solo'
                        ? 'var(--border-strong)'
                        : isEnabled && snapshot?.mcpListening
                          ? 'var(--ok)'
                          : 'var(--border-strong)',
                    opacity: isEnabled ? 0.9 : 0.45,
                  }}
                />
                <span>{ORCHESTRATION_MODE_META[mode].label}</span>
                {moonshotBoost && (
                  <Sparkles size={10} style={{ color: 'var(--warn)' }} className="shrink-0" />
                )}
              </>
            )}
            {hasAlert && busy && (
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: brakeOpen ? 'var(--danger)' : 'var(--warn)' }}
              />
            )}
          </button>
          <OrchestratorPopoverPanel
            open={open}
            anchorRef={btnRef}
            placement="down"
            onClose={() => setOpen(false)}
            ctx={ctx}
            actions={actions}
          />
        </>
      );
    };

    const ComposerOrchestratorBadge: React.FC<{ groupId: string; tab: PaneTabRecord }> = ({
      groupId,
      tab,
    }) => {
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const cfg = ctx.config.useConfig();
      const [open, setOpen] = useState(false);
      const btnRef = useRef<HTMLButtonElement | null>(null);

      if (cfg.enabled === false || tab.state?.adapterId === 'agent-pi') return null;

      const tabState = (tab.state || {}) as {
        sessionId?: string;
        externalSessionId?: string | null;
        agyConversationId?: string | null;
        orchestrationMode?: OrchestrationMode;
        moonshotBoost?: boolean;
      };
      const tabSessionId = typeof tabState.sessionId === 'string' ? tabState.sessionId : '';

      const globalMode: OrchestrationMode =
        cfg.orchestrationMode === 'solo' ||
        cfg.orchestrationMode === 'efficiency' ||
        cfg.orchestrationMode === 'performance'
          ? cfg.orchestrationMode
          : 'efficiency';
      const mode: OrchestrationMode =
        tabState.orchestrationMode === 'solo' ||
        tabState.orchestrationMode === 'efficiency' ||
        tabState.orchestrationMode === 'performance'
          ? tabState.orchestrationMode
          : globalMode;
      const rawMoonshot =
        typeof tabState.moonshotBoost === 'boolean'
          ? tabState.moonshotBoost
          : Boolean(cfg.moonshotBoost);
      const moonshotBoost = rawMoonshot && mode !== 'solo';

      // Count delegated workers belonging to THIS chat session so solo tabs never show another tab's workers
      const sessionTasks = tabSessionId
        ? (snapshot?.tasks ?? []).filter((t) => t.parentSessionId === tabSessionId)
        : [];
      const active = sessionTasks.filter(
        (t) => t.status === 'running' || t.status === 'awaiting_user'
      ).length;
      const queued = sessionTasks.filter((t) => t.status === 'queued').length;
      const cooldownCount = mode !== 'solo' ? (snapshot?.cooldowns.length ?? 0) : 0;
      const brakeOpen = mode !== 'solo' && snapshot != null && snapshot.brakeState !== 'closed';
      const busy = active > 0 || queued > 0;

      const handleSelectMode = (nextMode: OrchestrationMode) => {
        useLayoutStore.getState().updateTabState(groupId, tab.id, {
          orchestrationMode: nextMode,
          orchestrationModePinned: true,
        });
        if (tabSessionId) {
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId,
              orchestrationMode: nextMode,
              moonshotBoost: rawMoonshot,
            })
            .catch(() => {});
          if (mode !== nextMode) {
            useChatSessionStore
              .getState()
              .appendLocalNotice(
                tabSessionId,
                `위임 방식 변경  ${ORCHESTRATION_MODE_META[mode].label} → ${ORCHESTRATION_MODE_META[nextMode].label}`
              );
          }
        }
        const convId = tabState.externalSessionId || tabState.agyConversationId;
        if (convId) {
          saveSessionOrchestrationPref(convId, {
            orchestrationMode: nextMode,
            moonshotBoost: rawMoonshot,
          });
        }
      };

      const handleToggleMoonshot = () => {
        const nextMoonshot = !rawMoonshot;
        useLayoutStore.getState().updateTabState(groupId, tab.id, {
          moonshotBoost: nextMoonshot,
          moonshotBoostPinned: true,
        });
        if (tabSessionId) {
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId,
              orchestrationMode: mode,
              moonshotBoost: nextMoonshot,
            })
            .catch(() => {});
        }
        const convId = tabState.externalSessionId || tabState.agyConversationId;
        if (convId) {
          saveSessionOrchestrationPref(convId, {
            orchestrationMode: mode,
            moonshotBoost: nextMoonshot,
          });
        }
      };

      return (
        <div
          data-orchestrator-composer="true"
          data-orchestrator-session-id={tabSessionId || undefined}
          data-orchestrator-active-mode={mode}
          className="inline-flex items-center gap-1 shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            ref={btnRef}
            type="button"
            data-orchestrator-popover-trigger="true"
            aria-label={`협업 모드 · ${ORCHESTRATION_MODE_META[mode].label}`}
            aria-expanded={open}
            title={ORCHESTRATION_MODE_META[mode].tooltip}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 text-xs rounded-lg px-2 py-1.5 cursor-pointer hover:bg-[var(--surface)] transition-colors ${FOCUS_RING_CLS}`}
            style={{
              background: open ? 'var(--surface)' : undefined,
              color: brakeOpen
                ? 'var(--danger)'
                : cooldownCount
                  ? 'var(--warn)'
                  : busy || mode !== 'solo'
                    ? 'var(--accent)'
                    : 'var(--muted)',
            }}
          >
            <Network size={13} className="shrink-0" />
            <span className="hidden @[470px]:inline whitespace-nowrap">{ORCHESTRATION_MODE_META[mode].label}</span>
            {moonshotBoost && <Sparkles size={11} className="shrink-0" />}
            {busy && <span className="num">{active + queued}</span>}
          </button>
          <OrchestratorPopoverPanel
            session={{
              mode,
              moonshot: moonshotBoost,
              select: handleSelectMode,
              toggle: handleToggleMoonshot,
            }}
            open={open}
            anchorRef={btnRef}
            placement="up"
            onClose={() => setOpen(false)}
            ctx={ctx}
            actions={actions}
          />
        </div>
      );
    };

    // 3. 단독 페이지 (`paneType: 'orchestrator'` — 전체 화면 멀티모델 협업 제어·14-Way 벤치·파레토 맵·실시간 모니터)
    const BoundOrchestratorPane: React.FC<PaneComponentProps> = () => {
      const cfg = ctx.config.useConfig();
      const groups = useLayoutStore((s) => s.groups);
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const agyProfiles = useOrchestratorUiStore((s) => s.agyProfiles);
      const pendingFocusPrompts = useOrchestratorUiStore((s) => s.pendingFocusPrompts);
      const agyDefaultProfile = usePluginConfigStore(
        (s) => s.configsByPlugin['agent-agy']?.defaultAgentProfile
      );
      const cliCheck = useOrchestratorUiStore((s) => s.cliCheck);
      const checkingCli = useOrchestratorUiStore((s) => s.checkingCli);
      const runningHeartbeat = useOrchestratorUiStore((s) => s.runningHeartbeat);
      const routingPreviews = useOrchestratorUiStore((s) => s.routingPreviews);
      const loading = useOrchestratorUiStore((s) => s.loading);
      const loadingRouting = useOrchestratorUiStore((s) => s.loadingRouting);
      const connectionState = useOrchestratorUiStore((s) => s.connectionState);
      const lastError = useOrchestratorUiStore((s) => s.lastError);
      const cancellingTaskIds = useOrchestratorUiStore((s) => s.cancellingTaskIds);
      const clearingCooldownKey = useOrchestratorUiStore((s) => s.clearingCooldownKey);
      const resettingBrake = useOrchestratorUiStore((s) => s.resettingBrake);
      const globalMode = normalizeOrchMode(cfg.orchestrationMode, 'efficiency');
      const divergentChatCount = countDivergentChatTabs(groups, globalMode, Boolean(cfg.moonshotBoost));

      useEffect(() => {
        void refreshAgyProfiles();
      }, []);

      return (
        <OrchestratorPane
          ctx={ctx}
          cfg={cfg}
          snapshot={snapshot}
          agyProfiles={agyProfiles}
          defaultAgentProfile={
            typeof agyDefaultProfile === 'string' && agyDefaultProfile
              ? agyDefaultProfile
              : 'default'
          }
          onSetDefaultAgentProfile={(id) => void setDefaultAgentProfile(id)}
          focusPromptsSection={pendingFocusPrompts}
          onFocusedPromptsSection={() => store.getState().setPendingFocusPrompts(false)}
          cliCheck={cliCheck}
          checkingCli={checkingCli}
          runningHeartbeat={runningHeartbeat}
          routingPreviews={routingPreviews}
          loading={loading}
          loadingRouting={loadingRouting}
          connectionState={connectionState}
          lastError={lastError}
          cancellingTaskIds={cancellingTaskIds}
          clearingCooldownKey={clearingCooldownKey}
          resettingBrake={resettingBrake}
          onPatchConfig={handlePatchConfig}
          divergentChatCount={divergentChatCount}
          onApplyModeToAllChats={handleApplyModeToAllChats}
          onCheckCli={handleCheckCli}
          onRunQuotaHeartbeat={handleRunQuotaHeartbeat}
          onRefreshStatus={handleRefreshStatus}
          onRefreshRouting={handleRefreshRouting}
          onCancelTask={handleCancelTask}
          onClearCooldown={handleClearCooldown}
          onResetBrake={handleResetBrake}
        />
      );
    };

    // 4. 사이드바 상단 협업 메뉴
    const SidebarOrchestratorEntryButton: React.FC = () => {
      const groups = useLayoutStore((s) => s.groups);
      const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const cfg = ctx.config.useConfig();

      const { focusedTab, mode, moonshotBoost: rawMoonshotBoost } = resolveFocusedChatOrchestration(
        groups,
        focusedGroupId,
        cfg
      );
      const isFocused = focusedTab?.paneType === 'orchestrator';
      const isEnabled = cfg.enabled !== false && (snapshot ? snapshot.enabled : true);
      const sidebarModeText = !isEnabled ? '꺼짐' : ORCHESTRATION_MODE_META[mode].label;
      const moonshotBoost = rawMoonshotBoost && isEnabled;
      const active = snapshot?.activeTaskCount ?? 0;
      const queued = snapshot?.queuedTaskCount ?? 0;
      const cooldownCount = snapshot?.cooldowns.length ?? 0;
      const brakeOpen = snapshot != null && snapshot.brakeState !== 'closed';
      const busy = active > 0 || queued > 0;

      return (
        <button
          type="button"
          data-orchestrator-sidebar-entry="true"
          onClick={() => openOrchestratorPane({ splitIfMissing: false })}
          className="desk-nav-row justify-between"
          style={{
            background: isFocused ? 'var(--surface-active)' : undefined,
            color: isFocused ? 'var(--fg)' : 'var(--fg-soft)',
            fontWeight: isFocused ? 600 : 500,
          }}
          title="멀티모델 협업 단독 페이지 열기 (⌘⇧O)"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Network
              size={15}
              style={{
                color: brakeOpen
                  ? 'var(--sig-red)'
                  : cooldownCount > 0
                    ? 'var(--sig-amber)'
                    : busy
                      ? 'var(--accent)'
                      : 'var(--fg-soft)',
              }}
              className="shrink-0"
            />
            <div className="truncate">멀티모델 협업</div>
          </div>
          <span className="flex items-center gap-1 shrink-0">
            {brakeOpen ? (
              <span className="text-[10.5px] font-semibold" style={{ color: 'var(--sig-red)' }}>
                브레이크
              </span>
            ) : cooldownCount > 0 ? (
              <span className="num text-[10.5px] font-semibold" style={{ color: 'var(--sig-amber)' }}>
                쿨다운 {cooldownCount}
              </span>
            ) : busy ? (
              <>
                <span
                  className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
                  style={{ background: 'var(--accent)' }}
                />
                <span className="num text-[10.5px] font-semibold" style={{ color: 'var(--accent)' }}>
                  워커 {active + queued}
                </span>
              </>
            ) : (
              <>
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{
                    background: isEnabled && mode !== 'solo' && snapshot?.mcpListening
                      ? 'var(--sig-green)'
                      : 'var(--muted)',
                    opacity: isEnabled ? 0.9 : 0.45,
                  }}
                />
                <span className="text-[10.5px] font-medium whitespace-nowrap" style={{ color: 'var(--muted)' }}>
                  {sidebarModeText}
                </span>
                {moonshotBoost && <Sparkles size={10} style={{ color: 'var(--sig-amber)' }} className="shrink-0" />}
              </>
            )}
          </span>
        </button>
      );
    };

    // 4B. 왼쪽 사이드바 컴팩트 위임 방식 & AGY 에이전트 컨트롤 (Mixdog 좌측 사이드바 패턴)
    const SidebarSessionControls: React.FC = () => {
      const groups = useLayoutStore((s) => s.groups);
      const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
      const agyProfiles = useOrchestratorUiStore((s) => s.agyProfiles);
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const agyDefaultProfile = usePluginConfigStore(
        (s) => s.configsByPlugin['agent-agy']?.defaultAgentProfile
      );
      const cfg = ctx.config.useConfig();
      const [openMenu, setOpenMenu] = useState<'mode' | 'profile' | null>(null);
      const [autoSwitchNote, setAutoSwitchNote] = useState<string | null>(null);

      const focused = resolveFocusedChatOrchestration(groups, focusedGroupId, cfg);
      const focusedChat = focused.focusedTab?.paneType === 'chat' ? focused.focusedTab : null;
      const focusedState = (focused.focusedChatState || {}) as {
        adapterId?: string;
        sessionId?: string;
        externalSessionId?: string | null;
        agyConversationId?: string | null;
        agentProfile?: string;
      };
      const isEnabled = cfg.enabled !== false && (snapshot ? snapshot.enabled : true);
      const isPiChat = focusedState.adapterId === 'agent-pi';
      const isAgyChat = focusedState.adapterId === 'agent-agy';
      const showModeRow = isEnabled && !isPiChat;
      const showProfileRow =
        agyProfiles.length > 0 && (isAgyChat || !focusedChat);

      useEffect(() => {
        setAutoSwitchNote(null);
      }, [focusedChat?.id]);

      if (!showModeRow && !showProfileRow) return null;

      const activeMode = focused.mode;
      const moonshotOn = focused.moonshotBoost;
      const defaultProfileId =
        typeof agyDefaultProfile === 'string' && agyDefaultProfile ? agyDefaultProfile : 'default';
      const activeProfileId =
        isAgyChat
          ? focusedState.agentProfile || defaultProfileId
          : defaultProfileId;
      const activeProfileObj = agyProfiles.find((p) => p.id === activeProfileId);
      const isCoordinator = Boolean(
        activeProfileObj?.isCoordinator || activeProfileId.toLowerCase() === 'coordinator'
      );
      const scopeHint = focusedChat ? '이 대화' : '새 채팅 기본';

      const handleToggleMoonshot = () => {
        if (focusedChat && focused.focusedChatState) {
          const nextMoonshot = !focused.rawMoonshot;
          useLayoutStore.getState().updateTabState(focused.focusedGroupId, focusedChat.id, {
            moonshotBoost: nextMoonshot,
            moonshotBoostPinned: true,
          });
          const sid = typeof focusedState.sessionId === 'string' ? focusedState.sessionId : '';
          if (sid) {
            void ctx.rpc
              .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
                tabSessionId: sid,
                orchestrationMode: activeMode,
                moonshotBoost: nextMoonshot,
              })
              .catch(() => {});
          }
          const convId = focusedState.externalSessionId || focusedState.agyConversationId;
          if (convId) {
            saveSessionOrchestrationPref(convId, {
              orchestrationMode: activeMode,
              moonshotBoost: nextMoonshot,
            });
          }
          return;
        }
        handlePatchConfig({ moonshotBoost: !focused.rawMoonshot });
      };

      const handleSelectProfile = (profileId: string) => {
        if (focusedChat && isAgyChat) {
          const res = selectAgentProfileForTab(focused.focusedGroupId, focusedChat, profileId);
          setAutoSwitchNote(
            res.autoSwitchedToEfficiency
              ? '단독 → 효율 · 오케 MCP 연결'
              : null
          );
        } else {
          setAutoSwitchNote(null);
          void setDefaultAgentProfile(profileId);
        }
        setOpenMenu(null);
      };

      return (
        <div
          data-sidebar-session-controls="true"
          className="mt-1 pt-1.5 border-t flex flex-col gap-0.5"
          style={{ borderColor: 'var(--border)' }}
        >
          {showModeRow && (
            <div>
              <button
                type="button"
                data-sidebar-mode-trigger="true"
                aria-expanded={openMenu === 'mode'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setOpenMenu((v) => (v === 'mode' ? null : 'mode'))}
                className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                title={`위임 방식 (${scopeHint})`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Network
                    size={13.5}
                    className="shrink-0"
                    style={{ color: activeMode !== 'solo' ? 'var(--accent)' : 'var(--muted)' }}
                  />
                  <span className="text-[12px] font-medium truncate" style={{ color: 'var(--fg-soft)' }}>
                    위임 방식
                  </span>
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{
                      background:
                        activeMode !== 'solo' && snapshot?.mcpListening
                          ? 'var(--sig-green)'
                          : 'var(--muted)',
                      opacity: activeMode !== 'solo' ? 0.95 : 0.45,
                    }}
                  />
                  <span
                    className="text-[11.5px] font-medium whitespace-nowrap"
                    style={{ color: activeMode !== 'solo' ? 'var(--accent)' : 'var(--fg-soft)' }}
                  >
                    {ORCHESTRATION_MODE_META[activeMode].label}
                  </span>
                  {moonshotOn && <Sparkles size={10} style={{ color: 'var(--sig-amber)' }} className="shrink-0" />}
                  <ChevronDown
                    size={12}
                    className={`transition-transform duration-150 ${openMenu === 'mode' ? 'rotate-180' : ''}`}
                    style={{ color: 'var(--muted)' }}
                  />
                </span>
              </button>

              {openMenu === 'mode' && (
                <div
                  className="mt-0.5 mb-1 rounded-lg border p-1 space-y-0.5"
                  style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
                  role="group"
                  aria-label="위임 방식 선택"
                >
                  <div className="px-2 pt-0.5 pb-1 flex items-center justify-between text-[10px]" style={{ color: 'var(--muted)' }}>
                    <span>위임 방식</span>
                    <span>{scopeHint}</span>
                  </div>
                  {MODE_POPOVER_OPTIONS.map((opt) => {
                    const selected = activeMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={selected}
                        data-sidebar-mode-option={opt.id}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setAutoSwitchNote(null);
                          selectModeForFocusedOrGlobal(opt.id);
                          setOpenMenu(null);
                        }}
                        className={`w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                        style={{ background: selected ? 'var(--surface)' : 'transparent' }}
                      >
                        <div className="min-w-0">
                          <div
                            className="text-[11.5px] leading-tight"
                            style={{ color: 'var(--fg)', fontWeight: selected ? 600 : 500 }}
                          >
                            {opt.label}
                          </div>
                          <div className="text-[10px] leading-snug mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
                            {opt.desc}
                          </div>
                        </div>
                        <span className="w-3.5 flex items-center justify-center shrink-0">
                          {selected && <Check size={12.5} strokeWidth={2.2} style={{ color: 'var(--fg)' }} />}
                        </span>
                      </button>
                    );
                  })}
                  {activeMode !== 'solo' && (
                    <button
                      type="button"
                      aria-pressed={moonshotOn}
                      data-sidebar-moonshot-toggle="true"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleToggleMoonshot}
                      className={`mt-0.5 w-full px-2 py-1 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                    >
                      <span
                        className="inline-flex items-center gap-1.5 text-[11px]"
                        style={{ color: moonshotOn ? 'var(--accent)' : 'var(--fg-soft)' }}
                      >
                        <Sparkles size={10.5} />
                        <span>문샷 부스트</span>
                      </span>
                      <span
                        className="px-1.5 py-px rounded text-[9.5px] font-medium"
                        style={{
                          background: moonshotOn
                            ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))'
                            : 'var(--surface)',
                          color: moonshotOn ? 'var(--accent)' : 'var(--muted)',
                        }}
                      >
                        {moonshotOn ? '켬' : '끔'}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {showProfileRow && (
            <div>
              <button
                type="button"
                data-sidebar-agent-trigger="true"
                aria-expanded={openMenu === 'profile'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setOpenMenu((v) => (v === 'profile' ? null : 'profile'))}
                className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                title={`AGY 에이전트 프로필 (${isAgyChat ? '이 대화' : '새 채팅 기본'})`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {isCoordinator ? (
                    <Lock size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                  ) : (
                    <Cpu
                      size={13.5}
                      className="shrink-0"
                      style={{ color: activeProfileId !== 'default' ? 'var(--accent)' : 'var(--muted)' }}
                    />
                  )}
                  <span className="text-[12px] font-medium truncate" style={{ color: 'var(--fg-soft)' }}>
                    AGY 에이전트
                  </span>
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  <span
                    className="text-[11.5px] font-medium whitespace-nowrap"
                    style={{ color: activeProfileId !== 'default' ? 'var(--accent)' : 'var(--fg-soft)' }}
                  >
                    {formatProfileNoticeLabel(activeProfileId)}
                  </span>
                  <ChevronDown
                    size={12}
                    className={`transition-transform duration-150 ${openMenu === 'profile' ? 'rotate-180' : ''}`}
                    style={{ color: 'var(--muted)' }}
                  />
                </span>
              </button>

              {openMenu === 'profile' && (
                <div
                  className="mt-0.5 mb-1 rounded-lg border p-1 space-y-0.5"
                  style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
                  role="group"
                  aria-label="AGY 에이전트 프로필 선택"
                >
                  <div className="px-2 pt-0.5 pb-1 flex items-center justify-between text-[10px]" style={{ color: 'var(--muted)' }}>
                    <span>AGY 에이전트</span>
                    <span>{isAgyChat ? '이 대화' : '새 채팅 기본'}</span>
                  </div>
                  {agyProfiles.map((profile) => {
                    const selected = activeProfileId === profile.id;
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        aria-pressed={selected}
                        data-sidebar-agent-option={profile.id}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleSelectProfile(profile.id)}
                        className={`w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING_CLS}`}
                        style={{ background: selected ? 'var(--surface)' : 'transparent' }}
                        title={profile.sourcePath || profile.description}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1">
                            <span
                              className="text-[11.5px] leading-tight truncate"
                              style={{ color: 'var(--fg)', fontWeight: selected ? 600 : 500 }}
                            >
                              {profile.id === 'default' ? '기본' : profile.name}
                            </span>
                            {profile.isCoordinator && (
                              <Lock size={10} style={{ color: 'var(--muted)' }} className="shrink-0" />
                            )}
                            {profile.tools && profile.tools.length > 0 && (
                              <span
                                className="text-[9px] px-1 py-px rounded font-mono shrink-0"
                                style={{ background: 'var(--bg)', color: 'var(--muted)' }}
                              >
                                {profile.tools.length}툴
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] leading-snug mt-0.5 truncate" style={{ color: 'var(--muted)' }}>
                            {formatProfileSubtitle(profile)}
                          </div>
                        </div>
                        <span className="w-3.5 flex items-center justify-center shrink-0">
                          {selected && <Check size={12.5} strokeWidth={2.2} style={{ color: 'var(--fg)' }} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {(isCoordinator || autoSwitchNote) && openMenu !== 'profile' && (
                <div
                  data-sidebar-coordinator-note="true"
                  className="px-2.5 pb-1 flex items-center gap-1.5 text-[10.5px]"
                  style={{ color: 'var(--accent)' }}
                >
                  <Lock size={10} className="shrink-0" />
                  <span className="truncate">{autoSwitchNote || '오케 MCP 자동 연결'}</span>
                </div>
              )}
            </div>
          )}
        </div>
      );
    };

    // 5. 설정 섹션 (`settings.section` — 핵심 3설정 + CLI 연결 확인 + 우승 레시피 + 14-Way 벤치 + 접이식 고급 설정)
    const OrchestratorSettingsSection: React.FC = () => {
      const cfg = ctx.config.useConfig();
      const groups = useLayoutStore((s) => s.groups);
      const snapshot = useOrchestratorUiStore((s) => s.snapshot);
      const cliCheck = useOrchestratorUiStore((s) => s.cliCheck);
      const checkingCli = useOrchestratorUiStore((s) => s.checkingCli);
      const runningHeartbeat = useOrchestratorUiStore((s) => s.runningHeartbeat);
      const loading = useOrchestratorUiStore((s) => s.loading);
      const resettingBrake = useOrchestratorUiStore((s) => s.resettingBrake);
      const clearingCooldownKey = useOrchestratorUiStore((s) => s.clearingCooldownKey);
      const globalMode = normalizeOrchMode(cfg.orchestrationMode, 'efficiency');
      const divergentChatCount = countDivergentChatTabs(groups, globalMode, Boolean(cfg.moonshotBoost));

      useEffect(() => {
        void refreshStatus();
      }, []);

      return (
        <OrchestratorSettingsPanel
          cfg={cfg}
          snapshot={snapshot}
          cliCheck={cliCheck}
          checkingCli={checkingCli}
          runningHeartbeat={runningHeartbeat}
          loading={loading}
          resettingBrake={resettingBrake}
          clearingCooldownKey={clearingCooldownKey}
          onPatchConfig={handlePatchConfig}
          divergentChatCount={divergentChatCount}
          onApplyModeToAllChats={handleApplyModeToAllChats}
          onCheckCli={handleCheckCli}
          onRunQuotaHeartbeat={handleRunQuotaHeartbeat}
          onRefreshStatus={handleRefreshStatus}
          onClearCooldown={() => handleClearCooldown()}
          onResetBrake={handleResetBrake}
          onOpenStandalonePage={handleOpenStandaloneFromSettings}
        />
      );
    };

    ctx.panes.registerType({
      type: 'orchestrator',
      label: '멀티모델 협업',
      description: '단독·효율·성능 협업 모드, 검증 레시피, 14-Way 벤치마크 및 실시간 워커 제어',
      icon: Network,
      accentColor: '#8b5cf6',
      shortcut: '⌘⇧O',
      keepAlive: 'never',
      showInLauncher: true,
      showInOmnibox: true,
      order: 46,
      createDefaultState: () => ({
        title: '멀티모델 협업',
        state: {},
      }),
      matchOmnibox: (q: string) => {
        const lower = q.trim().toLowerCase();
        if (
          lower === 'orchestrator' ||
          lower === 'orch' ||
          lower === 'multi' ||
          lower === 'bench' ||
          lower === '14way' ||
          lower === '협업' ||
          lower === '멀티모델' ||
          lower === '오케스트레이터' ||
          lower === '벤치' ||
          lower === '벤치마크' ||
          lower === '문샷'
        ) {
          return { score: 95, label: '멀티모델 협업 단독 페이지 열기', init: {} };
        }
        return null;
      },
      Component: BoundOrchestratorPane,
    });

    ctx.slots.register('sidebar.section', {
      id: 'orchestrator-nav',
      zone: 'top',
      order: 20,
      Component: SidebarOrchestratorEntryButton,
    });

    ctx.slots.register('sidebar.section', {
      id: 'orchestrator-sidebar-controls',
      zone: 'top',
      order: 28,
      Component: SidebarSessionControls,
    });

    ctx.commands.register({
      id: 'agent-orchestrator:open-page',
      title: '멀티모델 협업 단독 페이지 열기',
      shortcut: 'Mod+Shift+O',
      run: (payload?: unknown) => {
        const opts = (payload && typeof payload === 'object' ? payload : undefined) as
          | { splitIfMissing?: boolean }
          | undefined;
        openOrchestratorPane({ splitIfMissing: opts?.splitIfMissing ?? false });
      },
    });

    ctx.slots.register('titlebar.actions', {
      id: 'orchestrator-titlebar-chip',
      zone: 'right',
      order: 10,
      Component: OrchestratorTitlebarChip,
    });

    ctx.slots.register('pane.widget', {
      id: 'orchestrator-composer-badge',
      targetPaneType: 'chat',
      anchor: PANE_WIDGET_ANCHORS.CHAT_COMPOSER_BADGE,
      order: 20,
      Component: ComposerOrchestratorBadge,
    });

    ctx.slots.register('settings.section', {
      id: 'agent-orchestrator-settings',
      group: '에이전트 · 모델',
      title: '멀티모델 협업',
      description: '단독·효율·성능 협업 모드, 검증 레시피, 공식 14-Way 벤치마크 및 자동 한도 우회를 설정합니다.',
      icon: Network,
      order: 26,
      schema: AGENT_ORCHESTRATOR_MANIFEST.configSchema,
      Component: OrchestratorSettingsSection,
      searchEntries: [
        {
          id: 'agent-orchestrator:overview',
          title: '멀티모델 협업 · 효율/성능 · 14-Way 벤치마크 · 자동 우회',
          description: '단독/효율/성능 3모드, 문샷 별동대, 네온·아스트라·오푸스 우승 레시피, 한도 85% 자동 우회',
          keywords: '멀티모델 협업 오케스트레이터 효율 성능 단독 문샷 벤치마크 아스트라 오푸스 네온 쿼타 자동우회',
        },
      ],
    });
  },
};
