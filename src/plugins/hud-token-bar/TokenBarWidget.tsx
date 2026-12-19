import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, ChevronDown, ChevronUp, X, RefreshCw } from 'lucide-react';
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
  selectHudQuotaView,
} from './quotaModel';

export interface TokenBarWidgetProps {
  groupId: string;
  tab: PaneTabRecord;
  ctx: DeskClientContext<HudTokenBarConfig>;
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

export function TokenNotice({ tab, ctx }: TokenBarWidgetProps) {
  const { adapterId, sessionId, hud, isCompacting } = useUsage(tab);
  return <CompactionNotice hud={hud} ctx={ctx} adapterId={adapterId} sessionId={sessionId} compacting={isCompacting} />;
}

function TokenBand({ data, label, accent }: {
  data: ReturnType<typeof useUsage>;
  label: string;
  accent: string;
}) {
  const { adapterId, effectiveModel, metrics, sessionId, ctxTokens, win, usedPct, hud } = data;
  const accountQuotaByAdapter = useChatSessionStore(s => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore(s => s.accountQuota);
  const quota = selectHudQuotaView({ adapterId, model: effectiveModel, metrics, accountQuotaByAdapter, legacyAgyQuota });
  const groups = quota.accountGroups ?? [];
  const rows = groups.length > 1
    ? groups.flatMap(g => g.buckets.slice(0, 1).map(bucket => ({ bucket, account: g.label })))
    : quota.buckets.map(bucket => ({ bucket, account: '' }));
  const pi = metrics?.piStats;
  const total = pi ? pi.input + pi.cacheWrite + pi.output + pi.cacheRead : undefined;
  const elapsed = useChatSessionStore(s => {
    const last = s.messagesBySession[sessionId]?.at(-1);
    if (last?.role !== 'assistant' || last.streaming || !last.endedAt || !metrics?.lastCallAt ||
        metrics.lastCallAt < last.createdAt || metrics.lastCallAt > last.endedAt) return 0;
    return last.endedAt - last.createdAt;
  });
  const speed = metrics?.tokPerSec ?? (elapsed > 0 && metrics?.lastTurnOutput
    ? metrics.lastTurnOutput * 1000 / elapsed : null);
  const cell = 'flex flex-col justify-between gap-0.5 min-w-0 px-2.5 first:pl-3 @[440px]:first:pl-3.5 @[440px]:px-3 even:border-l @[580px]:[&:nth-child(3)]:border-l border-[var(--border)]';
  const heading = 'flex items-center justify-between gap-1 text-[10.5px] leading-[14px] font-medium text-[var(--muted)]';
  const value = 'text-[13.5px] font-semibold leading-[18px] tracking-[-0.015em] text-[var(--fg)]';
  const sub = 'text-[10.5px] leading-[14px] text-[var(--muted)] truncate';
  return (
    <span className="grid grid-cols-2 @[580px]:grid-cols-[1.24fr_1.04fr_0.94fr_1.12fr] gap-y-2 py-2">
      <span className={cell}>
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
      <span className={cell}>
        <span className={heading}>
          <span className="truncate text-[var(--fg-soft)]">직전 메시지</span>
          <span className="shrink-0 text-[var(--fg-soft)] opacity-85" title={metrics?.tokPerSec == null && speed != null ? '도구 대기 시간을 포함한 평균 출력 속도' : undefined}>
            {speed == null ? '—' : (metrics?.tokPerSec == null ? '≈' : '') + Math.round(speed)} tok/s
          </span>
        </span>
        <strong className={value + ' truncate'}>{fmtKo(metrics?.lastTurnTokens)}</strong>
        <span className={sub}>요청 {metrics?.lastTurnCalls ?? 0}회 · 출력 {fmtKo(metrics?.lastTurnOutput)}</span>
      </span>
      <span className={cell}>
        <span className={heading}>
          <span className="truncate text-[var(--fg-soft)]">이 채팅 누적</span>
        </span>
        <strong className={value + ' truncate'}>{fmtKo(metrics?.sessionCumulative)}</strong>
        <span className={sub}>누적 적중률 {metrics?.invocations ? metrics.overallCacheHitPct + '%' : '—'}</span>
      </span>
      <span className={cell}>
        {rows.length ? <>
          <span className={heading}>
            <span className="truncate text-[var(--fg-soft)]">{quota.title} · 사용</span>
          </span>
          <span className="flex flex-col gap-1 my-auto">
            {rows.slice(0, 2).map(({ bucket: b, account }) => {
              const pct = bucketUsedPct(b);
              const tick = computePaceTickPct(inferBucketWindow(b), b.resetTime, b.resetInSeconds);
              return (
                <span key={account + b.id} className="flex items-center gap-1.5 text-[10.5px] leading-[14px]" title={fmtReset(b.resetInSeconds, b.resetTime)}>
                  <span className="max-w-[46%] truncate text-[var(--muted)]">{account && account + ' · '}{bucketWindowLabel(b)}</span>
                  <span className="track flex-1">
                    <span className="track-fill block" style={{ width: pct + '%', background: pct >= 95 ? 'var(--danger)' : undefined }} />
                    {tick != null && <span className="track-tick" style={{ left: tick + '%' }} />}
                  </span>
                  <strong className="text-[var(--fg)] font-semibold shrink-0">{pct}%</strong>
                </span>
              );
            })}
          </span>
        </> : total != null || !metrics?.invocations ? <>
          <span className={heading}>
            <span className="truncate text-[var(--fg-soft)]">총 토큰</span>
          </span>
          <strong className={value + ' truncate'}>{fmtKo(total)}</strong>
          <span className={sub}>캐시 읽기 {fmtKo(pi?.cacheRead)}</span>
        </> : <>
          <span className={heading}>
            <span className="truncate text-[var(--fg-soft)]">총 요청</span>
          </span>
          <strong className={value + ' truncate'}>{metrics.invocations}회</strong>
          <span className={sub}>최근 캐시 읽기 {fmtKo(metrics.lastCacheRead)}</span>
        </>}
      </span>
    </span>
  );
}

export function TokenBarWidget({ groupId, tab, ctx }: TokenBarWidgetProps) {
  const data = useUsage(tab);
  const { metrics, ctxTokens, win, usedPct, hud, isCompacting } = data;
  const bandRef = useRef<HTMLDivElement>(null);
  const detailBtnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const cfg = ctx.config.useConfig();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ right: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const close = useCallback(() => setOpen(false), []);

  const updatePos = useCallback(() => {
    const anchor = bandRef.current ?? detailBtnRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const panelWidth = Math.min(392, vw - 24);
    const right = Math.max(12, Math.min(vw - rect.right, vw - panelWidth - 12));
    const spaceAbove = rect.top - 16;
    const spaceBelow = vh - rect.bottom - 16;
    const openBelow = spaceBelow > spaceAbove && spaceAbove < 280;
    if (openBelow) {
      setPos({ right, top: Math.round(rect.bottom + 8), maxHeight: Math.max(160, Math.round(spaceBelow)) });
    } else {
      setPos({ right, bottom: Math.round(vh - rect.top + 8), maxHeight: Math.max(160, Math.round(spaceAbove)) });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePos();
  }, [open, cfg.forceCompact, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (detailBtnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, updatePos]);

  const pct = Math.min(100, Math.max(0, Math.round(usedPct)));
  const label = isCompacting ? '압축 중' : ctxTokens && !pct ? '<1%' : pct + '%';
  const compact = Boolean(cfg.forceCompact) && !hud.imminent;
  const used = Math.max(0, Math.min(100, usedPct));
  const title = `컨텍스트 ${metrics?.contextEstimated ? '약 ' : ''}${label} · ${fmtKo(ctxTokens)} / ${fmtKo(win)} 토큰`;
  const accent = hud.imminent || pct >= 90 ? 'var(--warn)' : pct >= (cfg.newRoomWarnPct ?? 35) ? 'var(--accent)' : 'var(--fg-soft)';
  const action = hud.imminent ? '압축 임박으로 펼쳐짐' : compact ? '토큰 밴드 펼치기' : '토큰 밴드 한 줄로 접기';
  const toggleCompact = () => {
    if (hud.imminent) return;
    void ctx.config.set({ forceCompact: !compact });
  };
  const focusRing = 'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40';
  return <>
    <div
      ref={bandRef}
      className="flex items-stretch rounded-t-[17px] border-b border-[var(--border)] text-[var(--muted)] select-none"
      style={{ background: 'color-mix(in srgb, var(--surface) 58%, var(--card))' }}
    >
      <button type="button" title={action + ' · ' + title} aria-label={action} aria-expanded={!compact}
        disabled={hud.imminent}
        onMouseDown={e => e.preventDefault()}
        onClick={toggleCompact}
        className={`@container flex-1 min-w-0 text-left text-[11px] num rounded-tl-[17px] transition-colors enabled:cursor-pointer enabled:hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,transparent)] ${focusRing}`}>
        {compact ? (
          <span className="flex items-center gap-2.5 pl-3 @[440px]:pl-3.5 pr-3 h-8 text-[11.5px] whitespace-nowrap">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--fg-soft)]">
              <ChevronDown size={12} className="opacity-75" />
              <span>토큰</span>
            </span>
            <span className="text-[var(--fg)] font-medium">
              {metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)}
              <span className="hidden @[320px]:inline font-normal text-[var(--muted)]"> / {fmtKo(win)}</span>
            </span>
            <span className="track flex-1" aria-hidden>
              <span className="track-fill block" style={{ width: used + '%', background: accent }} />
              <CompactionTick hud={hud} />
            </span>
            <span className="font-semibold" style={{ color: accent }}>{label}</span>
            <span className="hidden @[420px]:inline border-l border-[var(--border)] pl-2.5">누적 {fmtKo(metrics?.sessionCumulative)}</span>
            <span className="hidden @[520px]:inline">캐시 {metrics?.invocations ? metrics.overallCacheHitPct + '%' : '—'}</span>
          </span>
        ) : <TokenBand data={data} label={label} accent={accent} />}
      </button>
      {compact ? (
        <button
          ref={detailBtnRef}
          type="button"
          aria-label="토큰 상세 보기"
          title="토큰 상세 보기"
          aria-expanded={open}
          onMouseDown={e => e.preventDefault()}
          onClick={() => setOpen(v => !v)}
          className={`inline-flex items-center justify-center gap-1 px-2.5 shrink-0 border-l border-[var(--border)] rounded-tr-[17px] text-[11px] font-medium cursor-pointer transition-colors hover:text-[var(--fg)] hover:bg-[color-mix(in_srgb,var(--fg)_4.5%,transparent)] ${focusRing}`}
          style={open ? { background: 'var(--surface-active)', color: 'var(--fg)' } : undefined}
        >
          <span className="hidden sm:inline">상세</span>
          <ArrowUpRight size={13} />
        </button>
      ) : (
        <div className="px-1.5 py-1.5 shrink-0 border-l border-[var(--border)] flex flex-col items-center justify-center gap-1">
          <button
            type="button"
            aria-label={action}
            title={action}
            disabled={hud.imminent}
            onMouseDown={e => e.preventDefault()}
            onClick={toggleCompact}
            className={`grid size-6 place-items-center rounded-md transition-colors enabled:cursor-pointer enabled:hover:text-[var(--fg)] enabled:hover:bg-[var(--surface-active)] disabled:opacity-35 ${focusRing}`}
          >
            <ChevronUp size={13} />
          </button>
          <button
            ref={detailBtnRef}
            type="button"
            aria-label="토큰 상세 보기"
            title="토큰 상세 보기"
            aria-expanded={open}
            onMouseDown={e => e.preventDefault()}
            onClick={() => setOpen(v => !v)}
            className={`grid size-6 place-items-center rounded-md cursor-pointer transition-colors hover:text-[var(--fg)] hover:bg-[var(--surface-active)] ${focusRing}`}
            style={open ? { background: 'var(--surface-active)', color: 'var(--fg)' } : undefined}
          >
            <ArrowUpRight size={13} />
          </button>
        </div>
      )}
    </div>
    {open && pos && typeof document !== 'undefined' && createPortal(
      <div
        ref={panelRef}
        role="dialog"
        aria-label="컨텍스트와 사용량"
        className="fixed z-[130] w-[392px] max-w-[calc(100vw-24px)] flex flex-col overflow-hidden rounded-2xl border"
        style={{
          right: `${pos.right}px`,
          top: pos.top != null ? `${pos.top}px` : undefined,
          bottom: pos.bottom != null ? `${pos.bottom}px` : undefined,
          maxHeight: `${pos.maxHeight}px`,
          background: 'var(--card)',
          color: 'var(--fg)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <TokenDetails data={data} groupId={groupId} tab={tab} ctx={ctx} close={close} />
      </div>,
      document.body
    )}
  </>;
}

function TokenDetails({ data, groupId, tab, ctx, close }: TokenBarWidgetProps & { data: ReturnType<typeof useUsage>; close: () => void }) {
  const { state, adapterId, sessionId, metrics, ctxTokens, effectiveModel, win, usedPct, hud, isCompacting } = data;
  const accountQuotaByAdapter = useChatSessionStore(s => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore(s => s.accountQuota);
  const loadingThisQuota = useChatSessionStore(s => Boolean(s.loadingQuotaByAdapter[adapterId]));
  const refreshAccountQuota = useChatSessionStore(s => s.refreshAccountQuota);
  const running = useChatSessionStore(s => Boolean(s.runningSessions[sessionId]));
  const [selected, setDrawerTab] = useState<'tools' | 'turns' | 'quota'>('turns');
  const hasToolData = Boolean(metrics?.toolDeltas?.length);
  const drawerTab = selected === 'tools' && !hasToolData ? 'turns' : selected;
  const [quotaDisplayMode, setQuotaDisplayMode] = useState<'used' | 'remaining'>('used');
  const [agyPoolOverride, setAgyPoolOverride] = useState<'gemini' | 'claude' | null>(null);
  const quotaView = selectHudQuotaView({ adapterId, model: effectiveModel, accountQuotaByAdapter, legacyAgyQuota, metrics, agyPoolOverride });
  const accountGroups = quotaView.accountGroups ?? [];
  const isMultiAccountQuota = accountGroups.length > 1;
  const activeBuckets = quotaView.buckets;
  const hasQuota = activeBuckets.length > 0 || accountGroups.some(g => g.buckets.length > 0);
  const autoCompactThreshold = hud.threshold;
  const compactBusy = isCompacting || Boolean(hud.activity);
  const supportsQuota = adapterId !== BUILTIN_PLUGIN_IDS.AGENT_PI;

  const handleOpenGlobalBand = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    close();
    openGlobalTokenBandPane({ splitIfMissing: false });
  };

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
        className="grid grid-cols-[44px_1fr_36px_44px] items-center gap-1.5 text-[11px]"
        title={
          unused
            ? `${lbl}: 미사용 (100% 남음)`
            : `${lbl}: ${used}% 사용 (${rem}% 남음)${reset ? ` · ${reset} 초기화` : ''}`
        }
      >
        <span className="truncate" style={{ color: 'var(--muted)' }}>
          {lbl}
        </span>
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
        <span className="num text-right truncate" style={{ color: 'var(--muted)' }}>
          {reset}
        </span>
      </div>
    );
  };

  const tabs = [
    ['turns', '최근 턴'] as const,
    ...(hasToolData ? [['tools', '도구'] as const] : []),
    ...(supportsQuota ? [['quota', '구독 한도'] as const] : []),
  ];

  return (
    <div className="flex flex-col min-h-0 max-h-full text-xs">
      {/* 컴팩트 헤더 */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-[var(--border)] bg-[var(--sidebar)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <strong className="text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--fg)]">컨텍스트 상세</strong>
          <span className="num rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--fg-soft)] truncate">
            {fmtKo(ctxTokens)} / {fmtKo(win)} · {usedPct}%
          </span>
        </div>
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={close}
          aria-label="사용량 닫기"
          className="grid size-6 place-items-center cursor-pointer rounded-md text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] transition-colors outline-none shrink-0"
        >
          <X size={13.5} />
        </button>
      </div>

      {/* 본문 스크롤 */}
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-3.5 py-3 space-y-3">
        {/* 문맥 진행 막대 + 압축 설정 요약 */}
        <div className="space-y-1.5">
          <div className="track">
            <span className="track-fill block" style={{ background: 'var(--accent)', width: Math.min(100, usedPct) + '%' }} />
            <CompactionTick hud={hud} />
          </div>
          {(hud.auto != null || hud.idle != null || hud.precompute != null || hud.threshold != null) && (
            <CompactionDetails hud={hud} />
          )}
        </div>

        {/* 세그먼트 탭 바 */}
        <div className="flex items-center justify-between gap-2">
          {tabs.length > 1 ? (
            <div className="inline-flex items-center rounded-lg bg-[var(--surface)] p-0.5 border border-[var(--border)]">
              {tabs.map(([key, label]) => {
                const activeTab = drawerTab === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => setDrawerTab(key)}
                    className="px-2.5 py-1 rounded-[6px] text-[11.5px] cursor-pointer transition-all outline-none"
                    style={
                      activeTab
                        ? { background: 'var(--card)', color: 'var(--fg)', fontWeight: 600, boxShadow: 'var(--shadow-sm)' }
                        : { color: 'var(--muted)', fontWeight: 500 }
                    }
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          ) : (
            <span className="text-[11.5px] font-semibold text-[var(--fg-soft)]">최근 턴 기록</span>
          )}
          {drawerTab === 'quota' && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => void refreshAccountQuota(true, adapterId)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] cursor-pointer text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)] transition-colors"
              title={`${quotaView.title} 새로고침`}
            >
              <RefreshCw size={11} className={loadingThisQuota ? 'animate-spin' : ''} />
              <span>갱신</span>
            </button>
          )}
        </div>

        {drawerTab === 'tools' ? (
          metrics?.toolDeltas && metrics.toolDeltas.length > 0 ? (
            <div className="space-y-2 max-h-40 overflow-y-auto scroll-thin pr-0.5">
              {metrics.toolDeltas.slice(0, 8).map((t) => (
                <div key={t.name} className="flex items-center gap-2 text-[11.5px]">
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
                  <span className="w-12 text-right font-semibold num text-[var(--fg)]">+{fmtKo(t.deltaTokens)}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--border)] py-4 text-center text-[11.5px] text-[var(--muted)]">
              이 대화에서 측정된 도구 호출이 아직 없습니다.
            </div>
          )
        ) : drawerTab === 'turns' ? (
          metrics?.recentTurns && metrics.recentTurns.length > 0 ? (
            <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--sidebar)] px-2.5 max-h-44 overflow-y-auto scroll-thin">
              {metrics.recentTurns.slice(0, 12).map((t) => (
                <div key={t.invocation} className="flex items-center justify-between gap-2 py-1.5 text-[11.5px]">
                  <span className="w-8 font-mono text-[11px] text-[var(--muted)] shrink-0">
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
                        ? `캐시 깨짐 ${t.cacheHitPct}%`
                        : `캐시 ${t.cacheHitPct}%`}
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
        ) : hasQuota ? (
          <div className="space-y-2.5">
            {isMultiAccountQuota ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg)]">
                    <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" />
                    <span>{quotaView.title}</span>
                  </span>
                  <span className="text-[11px] text-[var(--muted)]">
                    {quotaDisplayMode === 'used' ? '사용량 % · │ 균등' : '남은량 %'}
                  </span>
                </div>
                {accountGroups.map((group, idx) => (
                  <div
                    key={group.id}
                    className={`space-y-1 ${idx > 0 ? 'pt-2 border-t border-[var(--border)]' : ''}`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-semibold text-[var(--fg-soft)]">
                        {group.label}
                      </span>
                      {group.subtitle && (
                        <span className="truncate text-[10.5px] text-[var(--muted)]">
                          {group.subtitle}
                        </span>
                      )}
                    </div>
                    {group.buckets.length > 0 ? (
                      group.buckets.map((b) => renderQuotaRow(b))
                    ) : (
                      <div className="text-[11px] text-[var(--danger)]">
                        {group.error || '조회된 한도가 없습니다.'}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg)]">
                    <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" />
                    <span>{quotaView.title}</span>
                  </span>
                  <span className="text-[11px] text-[var(--muted)]">
                    {quotaDisplayMode === 'used' ? '사용량 % · │ 균등' : '남은량 %'}
                  </span>
                </div>
                {activeBuckets.map((b) => renderQuotaRow(b))}
              </div>
            )}
            <div className="flex items-center justify-between text-[11px] text-[var(--muted)]">
              <span>
                {quotaView.updatedAt
                  ? `${quotaView.sourceLabel} · ${fmtAgo(Date.parse(quotaView.updatedAt)) || '방금'}`
                  : quotaView.sourceLabel}
              </span>
              <div className="flex items-center gap-1.5">
                {quotaView.canToggleAgyPool && (
                  <button
                    type="button"
                    onClick={() =>
                      setAgyPoolOverride(quotaView.activeAgyPool === 'gemini' ? 'claude' : 'gemini')
                    }
                    className="px-2 py-0.5 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)]"
                  >
                    {quotaView.activeAgyPool === 'gemini' ? 'Claude·GPT 풀' : 'Gemini 풀'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setQuotaDisplayMode((m) => (m === 'used' ? 'remaining' : 'used'))}
                  className="px-2 py-0.5 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)]"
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
              onClick={() => void refreshAccountQuota(true, adapterId)}
              className="px-2 py-1 rounded-md border border-[var(--border)] text-[var(--fg-soft)] cursor-pointer hover:bg-[var(--surface)] shrink-0"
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
            className="h-7 px-2.5 rounded-lg border border-[var(--border)] bg-[var(--card)] text-[11.5px] font-medium text-[var(--fg-soft)] cursor-pointer transition-colors enabled:hover:bg-[var(--surface)] enabled:hover:text-[var(--fg)] disabled:opacity-40 disabled:cursor-not-allowed"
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
            className="h-7 px-2.5 rounded-lg border border-[var(--border)] bg-[var(--card)] text-[11.5px] font-medium text-[var(--fg-soft)] cursor-pointer transition-colors hover:bg-[var(--surface)] hover:text-[var(--fg)]"
          >
            새 대화
          </button>
        </div>
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={handleOpenGlobalBand}
          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-semibold cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]"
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
