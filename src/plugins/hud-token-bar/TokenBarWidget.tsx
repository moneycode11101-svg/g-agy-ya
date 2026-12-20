import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  usePluginConfigStore,
  type DeskClientContext,
  type PaneTabRecord,
} from '../../kernel/client';
import type { QuotaBucket } from '../../shared/types';
import { computePaceTickPct, fmtAgo, fmtKo, fmtReset } from '../../utils/formatKo';
import type { AgyPluginConfig } from '../agent-agy/types';
import { useChatSessionStore, type ChatTabState } from '../pane-chat/chatStore';
import type { HudTokenBarConfig } from './manifest';
import { ProviderIcon } from './ProviderIcon';
import { resolveCompactionHud } from './compactionModel';
import { CompactionDetails, CompactionNotice, CompactionTick } from './CompactionStatus';
import {
  bucketUsedPct,
  bucketWindowLabel,
  inferBucketWindow,
  inferDefaultContextWindow,
  openGlobalTokenBandPane,
  resolveTokenBarCacheStatus,
  selectHudQuotaView,
  type HudQuotaView,
} from './quotaModel';

export interface TokenBarWidgetProps {
  groupId: string;
  tab: PaneTabRecord;
  ctx: DeskClientContext<HudTokenBarConfig>;
}

const FOCUS_RING = 'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/45';
const MICRO_BTN = `grid size-[16px] place-items-center rounded text-[var(--muted)] transition-colors enabled:cursor-pointer enabled:hover:text-[var(--fg)] enabled:hover:bg-[var(--surface-active)] disabled:opacity-35 disabled:cursor-not-allowed shrink-0 ${FOCUS_RING}`;

interface DrawerUiState {
  open: boolean;
  drawerTab: 'turns' | 'tools' | 'quota';
  quotaDisplayMode: 'used' | 'remaining';
  agyPoolOverride: 'gemini' | 'claude' | null;
}

const DEFAULT_DRAWER_STATE: DrawerUiState = {
  open: false,
  drawerTab: 'turns',
  quotaDisplayMode: 'used',
  agyPoolOverride: null,
};

const drawerStates = new Map<string, DrawerUiState>();
const drawerListeners = new Map<string, Set<() => void>>();
const bandElements = new Map<string, HTMLElement>();
const drawerElements = new Map<string, HTMLElement>();

function getDrawerState(tabId: string): DrawerUiState {
  return drawerStates.get(tabId) ?? DEFAULT_DRAWER_STATE;
}

function emitDrawerState(tabId: string) {
  drawerListeners.get(tabId)?.forEach((fn) => fn());
}

function patchDrawerState(tabId: string, patch: Partial<DrawerUiState>) {
  const prev = getDrawerState(tabId);
  const next: DrawerUiState = { ...prev, ...patch };
  if (
    prev.open === next.open &&
    prev.drawerTab === next.drawerTab &&
    prev.quotaDisplayMode === next.quotaDisplayMode &&
    prev.agyPoolOverride === next.agyPoolOverride
  ) {
    return;
  }
  drawerStates.set(tabId, next);
  emitDrawerState(tabId);
}

function useTabDrawerState(tabId: string): DrawerUiState {
  const subscribe = useCallback(
    (listener: () => void) => {
      let set = drawerListeners.get(tabId);
      if (!set) {
        set = new Set();
        drawerListeners.set(tabId, set);
      }
      set.add(listener);
      return () => {
        const cur = drawerListeners.get(tabId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) drawerListeners.delete(tabId);
      };
    },
    [tabId]
  );
  return useSyncExternalStore(subscribe, () => getDrawerState(tabId), () => DEFAULT_DRAWER_STATE);
}

function useUsage(tab: PaneTabRecord) {
  const state = tab.state as ChatTabState;
  const sessionId = state?.sessionId || '';
  const adapterId = state?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const metrics = useChatSessionStore((s) => s.metricsBySession[sessionId]);
  const isCompacting = useChatSessionStore((s) => Boolean(s.compactingSessions[sessionId]));
  const adapterConfig = usePluginConfigStore(
    (s) => s.configsByPlugin[adapterId] as Partial<AgyPluginConfig> | undefined
  );
  const adapterDefaultModel = adapterConfig?.defaultModel;

  const effectiveModel =
    state?.model && state.model !== 'default' ? state.model : metrics?.model || adapterDefaultModel || '';

  const ctxTokens = metrics?.currentContext ?? 0;
  const win = metrics?.contextWindow || inferDefaultContextWindow(adapterId, effectiveModel);
  const usedPct =
    metrics?.contextWindow && metrics.usedPct != null
      ? metrics.usedPct
      : win > 0
        ? Number(((ctxTokens / win) * 100).toFixed(1))
        : 0;
  const hud = resolveCompactionHud(adapterId, effectiveModel, win, metrics, adapterConfig);
  return { state, adapterId, sessionId, metrics, ctxTokens, effectiveModel, win, usedPct, hud, isCompacting };
}

function useQuotaAndDisplay(data: ReturnType<typeof useUsage>, tab: PaneTabRecord, ctx: DeskClientContext<HudTokenBarConfig>) {
  const { adapterId, effectiveModel, metrics, ctxTokens, usedPct, hud, isCompacting } = data;
  const accountQuotaByAdapter = useChatSessionStore((s) => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore((s) => s.accountQuota);
  const cfg = ctx.config.useConfig();
  const drawer = useTabDrawerState(tab.id);

  const quotaView = selectHudQuotaView({
    adapterId,
    model: effectiveModel,
    accountQuotaByAdapter,
    legacyAgyQuota,
    metrics,
    agyPoolOverride: drawer.agyPoolOverride,
  });

  const pct = Math.min(100, Math.max(0, Math.round(usedPct)));
  const label = isCompacting ? '압축 중' : ctxTokens && !pct ? '<1%' : pct + '%';
  const compact = Boolean(cfg.forceCompact);
  const used = Math.max(0, Math.min(100, usedPct));
  const accent = hud.imminent || pct >= 90 ? 'var(--warn)' : pct >= (cfg.newRoomWarnPct ?? 35) ? 'var(--accent)' : 'var(--fg-soft)';

  return { cfg, drawer, quotaView, pct, label, compact, used, accent };
}

export function TokenNotice({ groupId, tab, ctx }: TokenBarWidgetProps) {
  const data = useUsage(tab);
  const { adapterId, sessionId, hud, isCompacting } = data;
  const { drawer, quotaView, label, compact, accent } = useQuotaAndDisplay(data, tab, ctx);
  const drawerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = drawerRef.current;
    if (drawer.open && el) drawerElements.set(tab.id, el);
    else drawerElements.delete(tab.id);
    return () => {
      drawerElements.delete(tab.id);
    };
  }, [tab.id, drawer.open]);

  const close = useCallback(() => patchDrawerState(tab.id, { open: false }), [tab.id]);

  const handleOpenGlobalBand = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation();
      close();
      openGlobalTokenBandPane({ splitIfMissing: false });
    },
    [close]
  );

  const handleToggleAgyPool = useCallback(() => {
    if (!quotaView.canToggleAgyPool) return;
    patchDrawerState(tab.id, {
      agyPoolOverride: quotaView.activeAgyPool === 'gemini' ? 'claude' : 'gemini',
    });
  }, [tab.id, quotaView.activeAgyPool, quotaView.canToggleAgyPool]);

  const handleToggleQuotaMode = useCallback(() => {
    patchDrawerState(tab.id, {
      quotaDisplayMode: drawer.quotaDisplayMode === 'used' ? 'remaining' : 'used',
    });
  }, [tab.id, drawer.quotaDisplayMode]);

  const showNotice = Boolean(hud.activity) || (hud.imminent && !isCompacting) || hud.resumeAt != null;
  if (!drawer.open && !showNotice) return null;

  return (
    <div className="space-y-1.5">
      {drawer.open && (
        <div
          ref={drawerRef}
          role="dialog"
          aria-label="컨텍스트와 사용량"
          className="token-drawer-in w-full max-h-[min(420px,55vh)] flex flex-col overflow-hidden rounded-2xl border @container"
          style={{
            background: 'var(--card)',
            color: 'var(--fg)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          <TokenDetails
            data={data}
            groupId={groupId}
            tab={tab}
            ctx={ctx}
            compact={compact}
            label={label}
            accent={accent}
            quotaView={quotaView}
            drawerTab={drawer.drawerTab}
            onSelectDrawerTab={(nextTab) => patchDrawerState(tab.id, { drawerTab: nextTab })}
            quotaDisplayMode={drawer.quotaDisplayMode}
            onToggleAgyPool={handleToggleAgyPool}
            onToggleQuotaMode={handleToggleQuotaMode}
            onOpenGlobalBand={handleOpenGlobalBand}
            close={close}
          />
        </div>
      )}
      <CompactionNotice hud={hud} ctx={ctx} adapterId={adapterId} sessionId={sessionId} compacting={isCompacting} />
    </div>
  );
}

function useLastTurnSpeed(sessionId: string, metrics: ReturnType<typeof useUsage>['metrics']) {
  const elapsed = useChatSessionStore(s => {
    const last = s.messagesBySession[sessionId]?.at(-1);
    if (last?.role !== 'assistant' || last.streaming || !last.endedAt || !metrics?.lastCallAt ||
        metrics.lastCallAt < last.createdAt || metrics.lastCallAt > last.endedAt) return 0;
    return last.endedAt - last.createdAt;
  });
  return metrics?.tokPerSec ?? (elapsed > 0 && metrics?.lastTurnOutput
    ? metrics.lastTurnOutput * 1000 / elapsed : null);
}

function formatHitPct(pct?: number | null): string {
  const val = Math.max(0, Math.min(100, pct ?? 0));
  return Number.isInteger(val) ? `${val}%` : `${val.toFixed(1)}%`;
}

function TokenBand({
  data,
  quotaView,
  quotaDisplayMode,
  label,
  accent,
  onToggleAgyPool,
  onToggleQuotaMode,
  onOpenGlobalBand,
  onToggleCompact,
}: {
  data: ReturnType<typeof useUsage>;
  quotaView: HudQuotaView;
  quotaDisplayMode: 'used' | 'remaining';
  label: string;
  accent: string;
  onToggleAgyPool: (e: React.MouseEvent) => void;
  onToggleQuotaMode: (e: React.MouseEvent) => void;
  onOpenGlobalBand: (e: React.MouseEvent) => void;
  onToggleCompact: (e: React.MouseEvent) => void;
}) {
  const { metrics, sessionId, ctxTokens, win, usedPct, hud } = data;
  const groups = quotaView.accountGroups ?? [];
  const rows = groups.length > 1
    ? groups.flatMap(g => g.buckets.slice(0, 1).map(bucket => ({ bucket, account: g.label })))
    : quotaView.buckets.map(bucket => ({ bucket, account: '' }));
  const pi = metrics?.piStats;
  const total = pi ? pi.input + pi.cacheWrite + pi.output + pi.cacheRead : undefined;
  const speed = useLastTurnSpeed(sessionId, metrics);

  const cell1 = 'flex flex-col justify-between gap-0.5 min-w-0 pl-3.5 @[440px]:pl-4 pr-2.5 @[440px]:pr-3 pb-1.5 @[580px]:pb-0';
  const cell2 = 'flex flex-col justify-between gap-0.5 min-w-0 pl-2.5 @[440px]:pl-3 pr-3 @[440px]:pr-3.5 @[580px]:pr-3 pb-1.5 @[580px]:pb-0 border-l border-[color-mix(in_srgb,var(--fg)_4.5%,transparent)]';
  const cell3 = 'flex flex-col justify-between gap-0.5 min-w-0 pl-3.5 @[440px]:pl-4 @[580px]:pl-3 pr-2.5 @[440px]:pr-3 pt-1.5 @[580px]:pt-0 border-t @[580px]:border-t-0 @[580px]:border-l border-[color-mix(in_srgb,var(--fg)_4.5%,transparent)]';
  const cell4 = 'flex flex-col justify-between gap-0.5 min-w-0 pl-2.5 @[440px]:pl-3 pr-3.5 @[440px]:pr-4 pt-1.5 @[580px]:pt-0 border-t @[580px]:border-t-0 border-l border-[color-mix(in_srgb,var(--fg)_4.5%,transparent)]';
  const heading = 'flex items-center justify-between gap-1 text-[10.5px] leading-[14px] font-medium text-[var(--muted)] min-w-0';
  const value = 'text-[13px] font-semibold leading-[17px] tracking-[-0.015em] text-[var(--fg)]';
  const sub = 'text-[10.5px] leading-[14px] text-[var(--muted)] truncate';

  return (
    <span className="grid grid-cols-2 @[580px]:grid-cols-[1.22fr_1.02fr_0.88fr_1.24fr] py-1.5 w-full">
      <span className={cell1}>
        <span className={heading}>
          <span className="truncate text-[var(--fg-soft)]">
            <span className="@[300px]:hidden">현재</span>
            <span className="hidden @[300px]:inline">지금 보내면</span>
          </span>
          <span className="shrink-0 opacity-85">/ {metrics?.contextWindow ? '' : '약 '}{fmtKo(win)}</span>
        </span>
        <span className="flex items-center gap-2 min-w-0">
          <strong className={value + ' shrink-0'}>{metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)}</strong>
          <span className="track flex-1 min-w-[28px]">
            <span className="track-fill block" style={{ width: Math.max(0, Math.min(100, usedPct)) + '%', background: accent }} />
            <CompactionTick hud={hud} />
          </span>
          <span className="text-[11px] font-semibold shrink-0" style={{ color: accent }}>{label}</span>
        </span>
        <span className={sub}>{metrics?.invocations ? `캐시 ${metrics.lastCacheHitPct}% 적중` : '새 대화 대기 중'}</span>
      </span>

      <span className={cell2}>
        <span className={heading}>
          <span className="truncate text-[var(--fg-soft)]">직전 메시지</span>
          <span className="shrink-0 text-[var(--fg-soft)] opacity-85" title={metrics?.tokPerSec == null && speed != null ? '도구 대기 시간을 포함한 평균 출력 속도' : undefined}>
            {speed == null ? '—' : (metrics?.tokPerSec == null ? '≈' : '') + Math.round(speed)} tok/s
          </span>
        </span>
        <strong className={value + ' truncate'}>{fmtKo(metrics?.lastTurnTokens)}</strong>
        <span className={sub}>요청 {metrics?.lastTurnCalls ?? 0}회 · 출력 {fmtKo(metrics?.lastTurnOutput)}</span>
      </span>

      <span className={cell3}>
        <span className={heading}>
          <span className="truncate text-[var(--fg-soft)]">이 채팅 누적</span>
        </span>
        <strong className={value + ' truncate'}>{fmtKo(metrics?.sessionCumulative)}</strong>
        <span className={sub}>누적 적중률 {metrics?.invocations ? metrics.overallCacheHitPct + '%' : '—'}</span>
      </span>

      <span className={cell4}>
        <span className={heading}>
          {rows.length ? (
            quotaView.canToggleAgyPool ? (
              <button
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={onToggleAgyPool}
                className={`truncate min-w-0 text-left text-[var(--fg-soft)] hover:text-[var(--fg)] hover:underline cursor-pointer rounded ${FOCUS_RING}`}
                title="클릭해서 반중력 Gemini ↔ Claude·GPT 풀 전환"
              >
                {quotaView.title}
              </button>
            ) : (
              <span className="truncate min-w-0 text-[var(--fg-soft)]">{quotaView.title}</span>
            )
          ) : (
            <span className="truncate min-w-0 text-[var(--fg-soft)]">
              {total != null || !metrics?.invocations ? '총 토큰' : '총 요청'}
            </span>
          )}
          <span className="inline-flex items-center gap-px shrink-0 -mr-0.5">
            {rows.length > 0 && (
              <button
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={onToggleQuotaMode}
                className={`px-1 py-0.5 rounded text-[10px] leading-none font-medium text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] transition-colors cursor-pointer whitespace-nowrap ${FOCUS_RING}`}
                title="클릭해서 사용량 % ↔ 남은량 % 전환"
              >
                {quotaDisplayMode === 'used' ? '사용' : '남음'}
              </button>
            )}
            <button
              type="button"
              aria-label="전체 토큰 밴드 보드 열기"
              title="3사 통합 토큰 밴드 보드 열기 (⌘⇧U)"
              onMouseDown={e => e.preventDefault()}
              onClick={onOpenGlobalBand}
              className={MICRO_BTN}
            >
              <ArrowUpRight size={11} />
            </button>
            <button
              type="button"
              aria-label="한 줄로 접기"
              title="한 줄로 접기"
              onMouseDown={e => e.preventDefault()}
              onClick={onToggleCompact}
              className={MICRO_BTN}
            >
              <ChevronUp size={11.5} />
            </button>
          </span>
        </span>
        {rows.length ? (
          <span className="flex flex-col gap-1 my-auto">
            {rows.slice(0, 2).map(({ bucket: b, account }) => {
              const used = bucketUsedPct(b);
              const rem = 100 - used;
              const pct = quotaDisplayMode === 'used' ? used : rem;
              const unused = b.remainingFraction != null && b.remainingFraction >= 0.9999;
              const tick = quotaDisplayMode === 'used' && !unused
                ? computePaceTickPct(inferBucketWindow(b), b.resetTime, b.resetInSeconds)
                : null;
              const reset = unused ? '대기' : fmtReset(b.resetInSeconds, b.resetTime);
              const lbl = bucketWindowLabel(b);
              return (
                <span
                  key={account + b.id}
                  className="flex items-center gap-1.5 text-[10.5px] leading-[14px]"
                  title={
                    unused
                      ? `${account ? account + ' · ' : ''}${lbl}: 미사용 (100% 남음)`
                      : `${account ? account + ' · ' : ''}${lbl}: ${used}% 사용 (${rem}% 남음)${reset ? ` · ${reset} 초기화` : ''}`
                  }
                >
                  <span className="max-w-[46%] truncate text-[var(--muted)]">{account && account + ' · '}{lbl}</span>
                  <span className="track flex-1">
                    <span
                      className="track-fill block"
                      style={{
                        width: pct === 0 ? '0%' : pct + '%',
                        minWidth: pct > 0 ? '2px' : '0px',
                        background: used >= 95 ? 'var(--danger)' : undefined,
                      }}
                    />
                    {tick != null && <span className="track-tick" style={{ left: tick + '%' }} />}
                  </span>
                  <strong
                    className="font-semibold shrink-0"
                    style={{ color: used >= 95 ? 'var(--danger)' : 'var(--fg)' }}
                  >
                    {pct}%
                  </strong>
                </span>
              );
            })}
          </span>
        ) : total != null || !metrics?.invocations ? (
          <>
            <strong className={value + ' truncate'}>{fmtKo(total)}</strong>
            <span className={sub}>캐시 읽기 {fmtKo(pi?.cacheRead)}</span>
          </>
        ) : (
          <>
            <strong className={value + ' truncate'}>{metrics.invocations}회</strong>
            <span className={sub}>최근 캐시 읽기 {fmtKo(metrics.lastCacheRead)}</span>
          </>
        )}
      </span>
    </span>
  );
}

export function TokenBarWidget({ tab, ctx }: TokenBarWidgetProps) {
  const data = useUsage(tab);
  const { adapterId, sessionId, effectiveModel, metrics, ctxTokens, win, hud, isCompacting } = data;
  const { drawer, quotaView, label, compact, accent } = useQuotaAndDisplay(data, tab, ctx);
  const speed = useLastTurnSpeed(sessionId, metrics);
  const invocations = metrics?.invocations ?? 0;
  const { justCompacted, cacheBroken } = resolveTokenBarCacheStatus(metrics);
  const accountGroups = quotaView.accountGroups ?? [];
  const isMultiAccountQuota = accountGroups.length > 1;
  const activeBuckets = quotaView.buckets;
  const hasQuota = activeBuckets.length > 0 || accountGroups.some((g) => g.buckets.length > 0);
  const bandRef = useRef<HTMLDivElement>(null);
  const [, setNowTick] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    patchDrawerState(tab.id, { agyPoolOverride: null });
  }, [tab.id, adapterId, effectiveModel]);

  useEffect(() => {
    const el = bandRef.current;
    if (el) bandElements.set(tab.id, el);
    return () => {
      bandElements.delete(tab.id);
      drawerElements.delete(tab.id);
      drawerStates.delete(tab.id);
      emitDrawerState(tab.id);
    };
  }, [tab.id]);

  useEffect(() => {
    if (!drawer.open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (bandElements.get(tab.id)?.contains(target)) return;
      if (drawerElements.get(tab.id)?.contains(target)) return;
      patchDrawerState(tab.id, { open: false });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        patchDrawerState(tab.id, { open: false });
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [tab.id, drawer.open]);

  const toggleOpen = () => {
    patchDrawerState(tab.id, { open: !drawer.open });
  };

  const toggleCompact = (e: React.MouseEvent) => {
    e.stopPropagation();
    void ctx.config.set({ forceCompact: !compact });
  };

  const handleOpenGlobalBand = (e: React.MouseEvent) => {
    e.stopPropagation();
    patchDrawerState(tab.id, { open: false });
    openGlobalTokenBandPane({ splitIfMissing: false });
  };

  const handleToggleAgyPool = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!quotaView.canToggleAgyPool) return;
    patchDrawerState(tab.id, {
      agyPoolOverride: quotaView.activeAgyPool === 'gemini' ? 'claude' : 'gemini',
    });
  };

  const handleToggleQuotaMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    patchDrawerState(tab.id, {
      quotaDisplayMode: drawer.quotaDisplayMode === 'used' ? 'remaining' : 'used',
    });
  };

  const renderCompactQuota = () => {
    if (!hasQuota) return null;
    const pctOf = (b: QuotaBucket) =>
      drawer.quotaDisplayMode === 'used' ? bucketUsedPct(b) : 100 - bucketUsedPct(b);
    const isDanger = (b: QuotaBucket) => bucketUsedPct(b) >= 95;
    const modeTag = drawer.quotaDisplayMode === 'remaining' ? ' 남음' : '';

    if (isMultiAccountQuota) {
      return (
        <span className="hidden @[340px]:inline-flex items-center gap-1.5 shrink-0">
          <span className="h-3 w-px bg-[var(--border-strong)] shrink-0" aria-hidden />
          {accountGroups.slice(0, 2).map((g, idx) => {
            const tag = g.accountId || `#${idx + 1}`;
            const h5 = g.buckets.find((b) => inferBucketWindow(b) === '5h');
            const wk = g.buckets.find((b) => inferBucketWindow(b) === 'weekly');
            const danger = Boolean((h5 && isDanger(h5)) || (wk && isDanger(wk)));
            return (
              <React.Fragment key={g.id}>
                {idx > 0 && <span className="text-[var(--border-strong)]">·</span>}
                <span className="inline-flex items-center gap-1">
                  <span className="text-[var(--muted)]">{tag}</span>
                  <strong
                    className="font-semibold"
                    style={{ color: danger ? 'var(--danger)' : 'var(--fg)' }}
                  >
                    {h5 && wk
                      ? `${pctOf(h5)}%·${pctOf(wk)}%`
                      : g.buckets[0]
                        ? `${pctOf(g.buckets[0])}%`
                        : '—'}
                  </strong>
                </span>
              </React.Fragment>
            );
          })}
        </span>
      );
    }

    const h5 = activeBuckets.find((b) => inferBucketWindow(b) === '5h');
    const wk = activeBuckets.find((b) => inferBucketWindow(b) === 'weekly');
    const items = h5 && wk
      ? [
          { b: h5, short: '5h', full: '5시간' },
          { b: wk, short: '주', full: '주간' },
        ]
      : activeBuckets.slice(0, 2).map((b) => ({
          b,
          short: bucketWindowLabel(b),
          full: bucketWindowLabel(b),
        }));

    return (
      <span className="hidden @[320px]:inline-flex items-center gap-1.5 shrink-0">
        <span className="h-3 w-px bg-[var(--border-strong)] shrink-0" aria-hidden />
        {items.map((item, idx) => (
          <React.Fragment key={item.b.id}>
            {idx > 0 && <span className="text-[var(--border-strong)]">·</span>}
            <span
              className="inline-flex items-center gap-1"
              title={`${quotaView.title} ${item.full}: ${bucketUsedPct(item.b)}% 사용 (${100 - bucketUsedPct(item.b)}% 남음)`}
            >
              <span className="text-[var(--muted)]">
                <span className="@[460px]:hidden">{item.short}</span>
                <span className="hidden @[460px]:inline">{item.full}</span>
              </span>
              <strong
                className="font-semibold"
                style={{ color: isDanger(item.b) ? 'var(--danger)' : 'var(--fg)' }}
              >
                {pctOf(item.b)}%
              </strong>
            </span>
          </React.Fragment>
        ))}
        {modeTag && <span className="hidden @[520px]:inline text-[var(--muted)] text-[10.5px]">{modeTag.trim()}</span>}
      </span>
    );
  };

  const bandTitle = `클릭해서 상세 토큰·도구별 증가·사용 한도 보기 · ${metrics?.contextEstimated ? '약 ' : ''}${fmtKo(ctxTokens)} / ${fmtKo(win)} (${label})`;

  return (
    <div
      ref={bandRef}
      role="button"
      tabIndex={0}
      aria-label="컨텍스트와 사용량 상세 열기"
      aria-expanded={drawer.open}
      title={bandTitle}
      onMouseDown={e => e.preventDefault()}
      onClick={toggleOpen}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleOpen();
        }
      }}
      className={`@container w-full min-w-0 select-none rounded-t-[18px] border-b border-[color-mix(in_srgb,var(--fg)_5%,transparent)] text-left text-[11.5px] font-sans tabular-nums text-[var(--muted)] cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--fg)_2.5%,transparent)] ${FOCUS_RING}`}
      style={{
        background: drawer.open
          ? 'color-mix(in srgb, var(--fg) 3%, transparent)'
          : 'color-mix(in srgb, var(--fg) 1.2%, transparent)',
      }}
    >
      {compact ? (
        <div className="flex items-center gap-2 py-1.5 px-3.5 text-[11.5px] font-sans tabular-nums whitespace-nowrap">
          <div className="flex items-center gap-2 min-w-0 overflow-hidden">
            <ProviderIcon adapterId={adapterId} size={12.5} tone="mono" className="shrink-0 opacity-65" />
            {invocations === 0 ? (
              <span className="inline-flex items-center gap-1.5 truncate">
                <span className="font-medium text-[var(--fg-soft)]">새 대화</span>
                <span className="text-[var(--border-strong)]">·</span>
                <span className="text-[var(--muted)]">
                  <strong className="font-semibold text-[var(--fg)]">0</strong> / {metrics?.contextWindow ? '' : '약 '}{fmtKo(win)}
                </span>
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1 shrink-0">
                  <strong
                    className="font-semibold"
                    style={{
                      color: cacheBroken
                        ? 'var(--danger)'
                        : hud.imminent
                          ? 'var(--warn)'
                          : 'var(--fg)',
                    }}
                  >
                    {metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)}
                  </strong>
                  <span
                    className="text-[11px] font-medium"
                    style={{ color: hud.imminent ? 'var(--warn)' : 'var(--muted)' }}
                  >
                    {label}
                  </span>
                </span>
                <span className="text-[var(--border-strong)] shrink-0">·</span>
                {isCompacting ? (
                  <span className="font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
                    압축 중…
                  </span>
                ) : justCompacted ? (
                  <span className="font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
                    {(metrics?.lastCacheHitPct ?? 0) > 0
                      ? `압축됨 ${formatHitPct(metrics?.lastCacheHitPct)}`
                      : '압축됨'}
                  </span>
                ) : cacheBroken ? (
                  <span className="font-semibold shrink-0" style={{ color: 'var(--danger)' }}>
                    캐시 깨짐
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 shrink-0">
                    <span className="text-[var(--muted)]">캐시</span>
                    <strong className="font-semibold text-[var(--fg)]">
                      {formatHitPct(metrics?.lastCacheHitPct)}
                    </strong>
                  </span>
                )}
              </>
            )}
            {renderCompactQuota()}
            {invocations > 0 && speed != null && (
              <span className="hidden @[480px]:inline-flex items-center gap-1 shrink-0">
                <span className="text-[var(--border-strong)]">·</span>
                <strong className="font-semibold text-[var(--fg)]">
                  {metrics?.tokPerSec == null ? '≈' : ''}{Math.round(speed)}
                </strong>
                <span className="text-[var(--muted)]">tok/s</span>
              </span>
            )}
            {invocations > 0 && (
              <span className="hidden @[560px]:inline-flex items-center gap-1 shrink-0">
                <span className="text-[var(--border-strong)]">·</span>
                <span className="text-[var(--muted)]">누적</span>
                <strong className="font-semibold text-[var(--fg)]">
                  {fmtKo(metrics?.sessionCumulative)}
                </strong>
              </span>
            )}
          </div>
          <span className="ml-auto inline-flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              aria-label="토큰 밴드 펼치기"
              title="4열 밴드로 펼치기"
              onMouseDown={e => e.preventDefault()}
              onClick={toggleCompact}
              className={`grid size-6 place-items-center rounded-md text-[var(--muted)] transition-colors cursor-pointer hover:text-[var(--fg)] hover:bg-[var(--surface-active)] ${FOCUS_RING}`}
            >
              <ChevronDown size={13} />
            </button>
            <button
              type="button"
              aria-label="전체 토큰 밴드 보드 열기"
              title="3사 통합 토큰 밴드 보드 열기 (⌘⇧U)"
              onMouseDown={e => e.preventDefault()}
              onClick={handleOpenGlobalBand}
              className={`grid size-6 place-items-center rounded-md text-[var(--muted)] transition-colors cursor-pointer hover:text-[var(--fg)] hover:bg-[var(--surface-active)] ${FOCUS_RING}`}
            >
              <ArrowUpRight size={12.5} />
            </button>
          </span>
        </div>
      ) : (
        <TokenBand
          data={data}
          quotaView={quotaView}
          quotaDisplayMode={drawer.quotaDisplayMode}
          label={label}
          accent={accent}
          onToggleAgyPool={handleToggleAgyPool}
          onToggleQuotaMode={handleToggleQuotaMode}
          onOpenGlobalBand={handleOpenGlobalBand}
          onToggleCompact={toggleCompact}
        />
      )}
    </div>
  );
}

function TokenDetails({
  data,
  groupId,
  tab,
  ctx,
  compact,
  label,
  accent,
  quotaView,
  drawerTab,
  onSelectDrawerTab,
  quotaDisplayMode,
  onToggleAgyPool,
  onToggleQuotaMode,
  onOpenGlobalBand,
  close,
}: TokenBarWidgetProps & {
  data: ReturnType<typeof useUsage>;
  compact: boolean;
  label: string;
  accent: string;
  quotaView: HudQuotaView;
  drawerTab: 'turns' | 'tools' | 'quota';
  onSelectDrawerTab: (tab: 'turns' | 'tools' | 'quota') => void;
  quotaDisplayMode: 'used' | 'remaining';
  onToggleAgyPool: () => void;
  onToggleQuotaMode: () => void;
  onOpenGlobalBand: (e?: React.MouseEvent) => void;
  close: () => void;
}) {
  const { state, adapterId, sessionId, metrics, ctxTokens, win, usedPct, hud, isCompacting } = data;
  const loadingThisQuota = useChatSessionStore(s => Boolean(s.loadingQuotaByAdapter[adapterId]));
  const refreshAccountQuota = useChatSessionStore(s => s.refreshAccountQuota);
  const running = useChatSessionStore(s => Boolean(s.runningSessions[sessionId]));

  const accountGroups = quotaView.accountGroups ?? [];
  const isMultiAccountQuota = accountGroups.length > 1;
  const activeBuckets = quotaView.buckets;
  const hasQuota = activeBuckets.length > 0 || accountGroups.some(g => g.buckets.length > 0);
  const autoCompactThreshold = hud.threshold;
  const compactBusy = isCompacting || Boolean(hud.activity);
  const supportsQuota = adapterId !== BUILTIN_PLUGIN_IDS.AGENT_PI;
  const { cacheBroken } = resolveTokenBarCacheStatus(metrics);
  const overallHit = Math.round(metrics?.overallCacheHitPct ?? 0);
  const hasCompactionInfo =
    hud.auto != null || hud.idle != null || hud.precompute != null || hud.threshold != null;

  const tps = useLastTurnSpeed(sessionId, metrics);

  const handleCompactClick = () => {
    close();
    void ctx.commands.execute('pane-chat:send-prompt', { groupId, tabId: tab.id, prompt: '/compact' });
  };

  const handleNewRoomClick = () => {
    close();
    ctx.workspace.openTab('chat', { cwd: state?.cwd, adapterId, profileId: state.profileId }, { groupId });
  };

  const renderQuotaRow = (b: QuotaBucket) => {
    const unused = b.remainingFraction != null && b.remainingFraction >= 0.9999;
    const used = bucketUsedPct(b);
    const rem = 100 - used;
    const displayPct = quotaDisplayMode === 'used' ? used : rem;
    const w = inferBucketWindow(b);
    const tickPct = unused ? null : computePaceTickPct(w, b.resetTime, b.resetInSeconds);
    const reset = unused ? '대기' : fmtReset(b.resetInSeconds, b.resetTime);
    const exhausted = used >= 95;
    const barColor = exhausted ? 'var(--danger)' : 'var(--fg)';
    const lbl = bucketWindowLabel(b);

    return (
      <div
        key={b.id}
        className="grid grid-cols-[44px_1fr_36px_44px] items-center gap-1.5 py-1 text-[11px]"
        title={
          unused
            ? `${lbl}: 미사용 (100% 남음)`
            : `${lbl}: ${used}% 사용 (${rem}% 남음)${reset ? ` · ${reset} 초기화` : ''}`
        }
      >
        <span className="truncate text-[var(--muted)]">{lbl}</span>
        <div className="track">
          <div
            className="track-fill"
            style={{
              width: displayPct === 0 ? '0%' : `${displayPct}%`,
              minWidth: displayPct > 0 ? '3px' : '0px',
              background: barColor,
            }}
          />
          {quotaDisplayMode === 'used' && tickPct != null && (
            <div className="track-tick" style={{ left: `${tickPct}%` }} />
          )}
        </div>
        <span
          className="num text-right font-semibold"
          style={{ color: exhausted ? 'var(--danger)' : 'var(--fg)' }}
        >
          {displayPct}%
        </span>
        <span className="num text-right truncate text-[var(--muted)]">{reset}</span>
      </div>
    );
  };

  const tabs = [
    ['turns', '최근 턴'] as const,
    ['tools', '도구별 증가'] as const,
    ...(supportsQuota ? [['quota', quotaView.title] as const] : []),
  ];

  return (
    <div className="flex flex-col min-h-0 max-h-full text-xs select-text">
      {/* 컴팩트 헤더 */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-[var(--border)] bg-[var(--sidebar)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <strong className="text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--fg)] shrink-0">
            컨텍스트 상세
          </strong>
          <span className="num rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-soft)] truncate">
            {metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)} / {fmtKo(win)} · {label}
          </span>
        </div>
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={close}
          aria-label="사용량 닫기"
          className={`grid size-6 place-items-center cursor-pointer rounded-md text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] transition-colors shrink-0 ${FOCUS_RING}`}
        >
          <X size={13.5} />
        </button>
      </div>

      {/* 본문 스크롤 */}
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-3.5 py-3 space-y-3">
        {/* 1줄 컴팩트 모드일 때만 요약 4지표 표시 (확장 모드에서는 아래 밴드와 중복 방지) */}
        {compact && (
          <div className="space-y-2 pb-2.5 border-b border-[var(--border)]">
            <div className="track">
              <span
                className="track-fill block"
                style={{ background: accent, width: Math.max(0, Math.min(100, usedPct)) + '%' }}
              />
              <CompactionTick hud={hud} />
            </div>
            <div className="grid grid-cols-2 @[440px]:grid-cols-4 gap-2 text-[11px]">
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--muted)]">지금 보내면</div>
                <div
                  className="num font-semibold text-[13.5px] leading-snug truncate"
                  style={{ color: cacheBroken ? 'var(--danger)' : 'var(--fg)' }}
                >
                  {metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)}
                </div>
                <div className="num text-[10.5px] text-[var(--muted)] truncate">
                  / {fmtKo(win)} ({label})
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--muted)]">직전 메시지</div>
                <div className="num font-semibold text-[13.5px] leading-snug text-[var(--fg)] truncate">
                  {fmtKo(metrics?.lastTurnTokens)}
                </div>
                <div className="num text-[10.5px] text-[var(--muted)] truncate">
                  {tps != null ? `${metrics?.tokPerSec == null ? '≈' : ''}${Math.round(tps)} tok/s` : `요청 ${metrics?.lastTurnCalls ?? 0}회`}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--muted)]">이 채팅 누적</div>
                <div className="num font-semibold text-[13.5px] leading-snug text-[var(--fg)] truncate">
                  {fmtKo(metrics?.sessionCumulative)}
                </div>
                <div className="num text-[10.5px] text-[var(--muted)] truncate">
                  요청 {metrics?.invocations ?? 0}회
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10.5px] text-[var(--muted)]">캐시 절약</div>
                <div className="num font-semibold text-[13.5px] leading-snug text-[var(--fg)] truncate">
                  {metrics?.invocations ? `${overallHit}%` : '—'}
                </div>
                <div className="text-[10.5px] text-[var(--muted)] truncate">평균</div>
              </div>
            </div>
          </div>
        )}

        {/* 압축 상태 칩 (알 수 있는 필드가 있을 때만 표시) */}
        {hasCompactionInfo && <CompactionDetails hud={hud} />}

        {/* 세그먼트 탭 바 */}
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex items-center rounded-lg bg-[var(--surface)] p-0.5 border border-[var(--border)] min-w-0 max-w-full overflow-x-auto scroll-thin">
            {tabs.map(([key, tabLabel]) => {
              const activeTab = drawerTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => onSelectDrawerTab(key)}
                  className={`px-2 @[340px]:px-2.5 py-1 rounded-[6px] text-[11.5px] whitespace-nowrap cursor-pointer transition-all shrink-0 ${FOCUS_RING}`}
                  style={
                    activeTab
                      ? { background: 'var(--card)', color: 'var(--fg)', fontWeight: 600, boxShadow: 'var(--shadow-sm)' }
                      : { color: 'var(--muted)', fontWeight: 500 }
                  }
                >
                  {tabLabel}
                </button>
              );
            })}
          </div>
          {drawerTab === 'quota' && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => void refreshAccountQuota(true, adapterId)}
              aria-label={`${quotaView.title} 새로고침`}
              className={`inline-flex items-center gap-1 px-1.5 @[340px]:px-2 py-1 rounded-md text-[11px] cursor-pointer text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)] transition-colors shrink-0 ${FOCUS_RING}`}
              title={`${quotaView.title} 새로고침`}
            >
              <RefreshCw size={11.5} className={loadingThisQuota ? 'animate-spin' : ''} />
              <span className="hidden @[340px]:inline">갱신</span>
            </button>
          )}
        </div>

        {/* 탭 본문 */}
        {drawerTab === 'turns' ? (
          metrics?.recentTurns && metrics.recentTurns.length > 0 ? (
            <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--sidebar)] px-2.5 max-h-44 overflow-y-auto scroll-thin">
              {metrics.recentTurns.slice(0, 12).map((t) => (
                <div key={t.invocation} className="flex items-center justify-between gap-2 py-1.5 text-[11.5px]">
                  <span className="w-8 font-sans tabular-nums text-[11px] text-[var(--muted)] shrink-0">
                    #{t.invocation}
                  </span>
                  <span className="w-14 font-semibold num text-[var(--fg)] shrink-0">{fmtKo(t.contextAtCall)}</span>
                  <span
                    className="rounded-md px-1.5 py-0.5 text-[10.5px] num font-medium shrink-0"
                    style={{
                      background: t.compacted
                        ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                        : t.cacheMiss
                          ? 'color-mix(in srgb, var(--danger) 10%, transparent)'
                          : 'var(--surface)',
                      color: t.compacted ? 'var(--accent)' : t.cacheMiss ? 'var(--danger)' : 'var(--fg-soft)',
                    }}
                  >
                    {t.compacted
                      ? '압축됨'
                      : t.cacheMiss
                        ? `캐시 깨짐 ${Math.round(t.cacheHitPct)}%`
                        : `캐시 ${Math.round(t.cacheHitPct)}%`}
                  </span>
                  <span className="flex-1 text-right num text-[11px] text-[var(--muted)]">
                    {t.tokPerSec != null ? `${Math.round(t.tokPerSec)} tok/s` : '—'}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--border)] py-4 text-center text-[11.5px] text-[var(--muted)]">
              아직 호출 기록이 없습니다.
            </div>
          )
        ) : drawerTab === 'tools' ? (
          metrics?.toolDeltas && metrics.toolDeltas.length > 0 ? (
            <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--sidebar)] px-2.5 max-h-44 overflow-y-auto scroll-thin">
              {metrics.toolDeltas.slice(0, 8).map((t) => (
                <div key={t.name} className="flex items-center gap-2 py-1.5 text-[11.5px]">
                  <code className="w-24 truncate font-mono text-[11px] text-[var(--fg)]">{t.name}</code>
                  <span className="w-8 text-[10.5px] num text-[var(--muted)] shrink-0">
                    {t.count}회
                  </span>
                  <div className="flex-1 track">
                    <div
                      className="track-fill"
                      style={{ width: `${Math.max(4, t.sharePct)}%`, background: 'var(--fg)' }}
                    />
                  </div>
                  <span className="w-12 text-right font-semibold num text-[var(--fg)] shrink-0">
                    +{fmtKo(t.deltaTokens)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--border)] py-4 text-center text-[11.5px] text-[var(--muted)]">
              이 대화에서 측정된 도구 호출이 아직 없습니다.
            </div>
          )
        ) : hasQuota ? (
          <div className="space-y-2.5">
            <div className="rounded-xl border border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 space-y-2">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg)]">
                  <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" />
                  <span>{quotaView.title}</span>
                </span>
                <span className="text-[11px] text-[var(--muted)]">
                  {quotaDisplayMode === 'used' ? '사용량 % · │ 균등' : '남은량 %'}
                </span>
              </div>
              {isMultiAccountQuota ? (
                <div className="space-y-2">
                  {accountGroups.map((group, idx) => (
                    <div
                      key={group.id}
                      className={`space-y-0.5 ${idx > 0 ? 'pt-2 border-t border-[var(--border)]' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] pb-0.5">
                        <span className="font-semibold text-[var(--fg-soft)]">{group.label}</span>
                        {group.subtitle && (
                          <span className="truncate text-[10.5px] text-[var(--muted)]">{group.subtitle}</span>
                        )}
                      </div>
                      {group.buckets.length > 0 ? (
                        <div className="divide-y divide-[var(--border)]">
                          {group.buckets.map((b) => renderQuotaRow(b))}
                        </div>
                      ) : (
                        <div className="text-[11px] text-[var(--danger)]">
                          {group.error || '조회된 한도가 없습니다.'}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border)]">
                  {activeBuckets.map((b) => renderQuotaRow(b))}
                </div>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--muted)]">
              <span className="truncate">
                {quotaView.updatedAt
                  ? `${quotaView.sourceLabel} · ${fmtAgo(Date.parse(quotaView.updatedAt)) || '방금'}`
                  : quotaView.sourceLabel}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                {quotaView.canToggleAgyPool && (
                  <button
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={onToggleAgyPool}
                    className={`px-2 py-0.5 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)] transition-colors ${FOCUS_RING}`}
                  >
                    {quotaView.activeAgyPool === 'gemini' ? 'Claude·GPT 풀' : 'Gemini 풀'}
                  </button>
                )}
                <button
                  type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={onToggleQuotaMode}
                  className={`px-2 py-0.5 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)] transition-colors ${FOCUS_RING}`}
                >
                  {quotaDisplayMode === 'used' ? '남은량 %' : '사용량 %'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--border)] px-3 py-3 text-[11.5px] text-[var(--muted)]">
            <span>
              {loadingThisQuota
                ? `${quotaView.sourceLabel} 한도를 불러오는 중…`
                : quotaView.error || `${quotaView.title}를 아직 불러오지 못했습니다.`}
            </span>
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => void refreshAccountQuota(true, adapterId)}
              className={`px-2 py-1 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)] shrink-0 ${FOCUS_RING}`}
            >
              다시 조회
            </button>
          </div>
        )}
      </div>

      {/* 하단 액션 바 */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-t border-[var(--border)] bg-[var(--sidebar)] shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={compactBusy || running || !metrics?.invocations}
            onMouseDown={e => e.preventDefault()}
            onClick={handleCompactClick}
            className={`h-7 px-2.5 rounded-lg border border-[var(--border)] bg-[var(--card)] text-[11.5px] font-medium text-[var(--fg-soft)] cursor-pointer transition-colors enabled:hover:bg-[var(--surface)] enabled:hover:text-[var(--fg)] disabled:opacity-40 disabled:cursor-not-allowed ${FOCUS_RING}`}
            style={compactBusy ? { color: 'var(--accent)' } : undefined}
            title={
              compactBusy
                ? '컨텍스트 압축 진행 중…'
                : autoCompactThreshold
                  ? `수동 /compact 실행 (자동 압축 기준: ${fmtKo(autoCompactThreshold)})`
                  : '수동 /compact 실행'
            }
          >
            {compactBusy ? '압축 중…' : '문맥 압축'}
          </button>
          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={handleNewRoomClick}
            className={`h-7 px-2.5 rounded-lg border border-[var(--border)] bg-[var(--card)] text-[11.5px] font-medium text-[var(--fg-soft)] cursor-pointer transition-colors hover:bg-[var(--surface)] hover:text-[var(--fg)] ${FOCUS_RING}`}
          >
            새 대화
          </button>
        </div>
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={onOpenGlobalBand}
          className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-semibold cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] ${FOCUS_RING}`}
          style={{ color: 'var(--accent)' }}
          title="전체 사용량 보기 (⌘⇧U)"
        >
          <span>전체 보드</span>
          <ArrowUpRight size={12.5} />
        </button>
      </div>
    </div>
  );
}
