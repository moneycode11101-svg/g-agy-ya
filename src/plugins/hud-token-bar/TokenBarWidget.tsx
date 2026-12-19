import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, X, RefreshCw } from 'lucide-react';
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

export function TokenBarWidget({ groupId, tab, ctx }: TokenBarWidgetProps) {
  const data = useUsage(tab);
  const { metrics, ctxTokens, win, usedPct, hud, isCompacting } = data;
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const cfg = ctx.config.useConfig();
  const [open, setOpen] = useState(false);
  const close = () => panel.current?.hidePopover();

  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [open]);


  const pct = Math.min(100, Math.max(0, Math.round(usedPct)));
  const label = isCompacting ? '압축 중' : ctxTokens && !pct ? '<1%' : pct + '%';
  const compact = cfg.forceCompact && !hud.imminent;
  const used = Math.max(0, Math.min(100, usedPct));
  const title = `컨텍스트 ${metrics?.contextEstimated ? '약 ' : ''}${label} · ${fmtKo(ctxTokens)} / ${fmtKo(win)} 토큰`;
  const accent = hud.imminent || pct >= 90 ? 'var(--warn)' : pct >= (cfg.newRoomWarnPct ?? 35) ? 'var(--accent)' : 'var(--fg-soft)';
  return <>
    <button type="button" aria-label={title} title={title} popoverTarget={id} aria-expanded={open}
      onClick={event => {
        const el = panel.current;
        if (!el || open) return;
        const { right, top } = event.currentTarget.getBoundingClientRect();
        el.style.right = Math.max(12, Math.min(innerWidth - right, innerWidth - 504)) + 'px';
        el.style.bottom = Math.max(12, innerHeight - top + 8) + 'px';
        el.style.maxHeight = Math.max(120, top - 20) + 'px';
      }}
      className="flex items-center w-full min-w-0 gap-2 px-2 py-1.5 rounded-lg text-[11.5px] text-[var(--muted)] cursor-pointer hover:bg-[var(--surface)] num">
      <span className="shrink-0 font-medium text-[var(--fg-soft)]">토큰</span>
      {!compact && <span className="shrink-0">{metrics?.contextEstimated && '약 '}{fmtKo(ctxTokens)} / {!metrics?.contextWindow && '약 '}{fmtKo(win)}</span>}
      <span className="relative flex-1 h-1.5 rounded-full bg-[var(--surface-active)] overflow-hidden" aria-hidden>
        <span className="absolute inset-y-0 left-0 rounded-full" style={{
          width: used + '%', minWidth: used > 0 ? 2 : 0, background: pct >= 90 || hud.imminent ? accent : 'var(--accent)',
        }} />
        {hud.thresholdPct != null && <span className="absolute inset-y-0 w-px bg-[var(--muted)]" style={{ left: hud.thresholdPct + '%' }} />}
      </span>
      <span className="shrink-0 font-medium" style={{ color: accent }}>{label}</span>
      {!compact && metrics && <>
        <span className="hidden @[490px]:inline border-l border-[var(--border)] pl-2">최근 {fmtKo(metrics.lastTurnTokens)}</span>
        <span className="hidden @[590px]:inline">캐시 {Math.round(metrics.overallCacheHitPct)}%</span>
      </>}
      <ArrowUpRight size={13} className="shrink-0" />
    </button>
    <div popover="auto" id={id} ref={panel} role="dialog" aria-label="컨텍스트와 사용량"
      onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}
      className="fixed inset-auto m-0 w-[492px] max-w-[calc(100vw-24px)] overflow-y-auto scroll-thin rounded-2xl border"
      style={{ background: 'var(--card)', color: 'var(--fg)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-popover)' }}>
      {open && <TokenDetails data={data} groupId={groupId} tab={tab} ctx={ctx} close={close} />}
    </div>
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
  const turnTokens = metrics?.lastTurnTokens ?? 0;
  const turnCalls = metrics?.lastTurnCalls ?? 0;
  const tps = metrics?.tokPerSec;
  const cum = metrics?.sessionCumulative ?? 0;
  const overallHit = Math.round(metrics?.overallCacheHitPct ?? 0);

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

  return (
    <div className="px-4 py-3 text-xs space-y-3">
      <div className="flex items-center justify-between">
        <strong className="text-sm">컨텍스트 사용량</strong>
        <button type="button" onClick={close} aria-label="사용량 닫기" className="cursor-pointer p-1 rounded-md hover:bg-[var(--surface)]"><X size={14} /></button>
      </div>
      <div className="track">
        <span className="track-fill block" style={{ background: 'var(--accent)', width: Math.min(100, usedPct) + '%' }} />
        <CompactionTick hud={hud} />
      </div>
      <CompactionDetails hud={hud} />
      <div className="grid grid-cols-2 gap-2 pb-2.5 border-b text-[11px]" style={{ borderColor: 'var(--border)' }}>
          <div>
            <div style={{ color: 'var(--muted)' }}>현재 문맥{metrics?.contextEstimated ? ' · 압축 후 추정' : ''}</div>
            <div className="num font-bold text-[14px]">
              {fmtKo(ctxTokens)}{' '}
              <span className="font-normal text-[11px]" style={{ color: 'var(--muted)' }}>
                / {fmtKo(win)} ({usedPct}%)
              </span>
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--muted)' }}>직전 메시지</div>
            <div className="num font-bold text-[14px]">
              {fmtKo(turnTokens)}{' '}
              <span className="font-normal text-[11px]" style={{ color: 'var(--muted)' }}>
                {tps != null ? `${Math.round(tps)} tok/s` : `요청 ${turnCalls}회`}
              </span>
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--muted)' }}>이 채팅 누적</div>
            <div className="num font-bold text-[14px]">{fmtKo(cum)}</div>
          </div>
          <div>
            <div style={{ color: 'var(--muted)' }}>캐시 절약</div>
            <div className="num font-bold text-[14px]">
              {overallHit}%{' '}
              <span className="font-normal text-[11px]" style={{ color: 'var(--muted)' }}>
                평균
              </span>
            </div>
          </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-4">
          {([
            ['turns', '최근 대화'],
            ...(hasToolData ? [['tools', '도구'] as const] : []),
            ...(supportsQuota ? [['quota', '구독 한도'] as const] : []),
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setDrawerTab(key)}
              className="cursor-pointer pb-1 text-[12px] font-medium transition-colors"
              style={{
                color: drawerTab === key ? 'var(--fg)' : 'var(--muted)',
                borderBottom: drawerTab === key ? '1.5px solid var(--fg)' : '1.5px solid transparent',
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          {drawerTab === 'quota' && (
            <button
              type="button"
              onClick={() => void refreshAccountQuota(true, adapterId)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] cursor-pointer hover:bg-[var(--surface)]"
              style={{ color: 'var(--muted)' }}
              title={`${quotaView.title} 새로고침`}
            >
              <RefreshCw size={11} className={loadingThisQuota ? 'animate-spin' : ''} />
              <span>갱신</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenGlobalBand}
            className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer hover:bg-[var(--surface)]"
            style={{ color: 'var(--accent)' }}
            title="전체 사용량 보기 (⌘⇧U)"
          >
            <span>전체 보드</span>
            <ArrowUpRight size={11} />
          </button>
          <button
            type="button"
            disabled={compactBusy || running || !metrics?.invocations}
            onClick={handleCompactClick}
            className="px-2 py-0.5 rounded-md text-[11px] cursor-pointer hover:bg-[var(--surface)] disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ color: compactBusy ? 'var(--accent)' : 'var(--muted)' }}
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
            onClick={handleNewRoomClick}
            className="px-2 py-0.5 rounded-md text-[11px] cursor-pointer hover:bg-[var(--surface)]"
            style={{ color: 'var(--muted)' }}
          >
            새 대화
          </button>
        </div>
      </div>

      {drawerTab === 'tools' ? (
        metrics?.toolDeltas && metrics.toolDeltas.length > 0 ? (
          <div className="space-y-2 max-h-36 overflow-y-auto scroll-thin">
            {metrics.toolDeltas.slice(0, 8).map((t) => (
              <div key={t.name} className="flex items-center gap-2.5">
                <code className="w-28 truncate text-[11.5px]">{t.name}</code>
                <span className="w-9 text-[11px] num" style={{ color: 'var(--muted)' }}>
                  {t.count}회
                </span>
                <div className="flex-1 track">
                  <div
                    className="track-fill"
                    style={{ width: `${Math.max(4, t.sharePct)}%`, background: 'var(--fg)' }}
                  />
                </div>
                <span className="w-14 text-right font-semibold num">+{fmtKo(t.deltaTokens)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="py-1 text-[11.5px]" style={{ color: 'var(--muted)' }}>
            이 대화에서 측정된 도구 호출이 아직 없습니다.
          </div>
        )
      ) : drawerTab === 'turns' ? (
        metrics?.recentTurns && metrics.recentTurns.length > 0 ? (
          <div className="divide-y max-h-36 overflow-y-auto scroll-thin" style={{ borderColor: 'var(--border)' }}>
            {metrics.recentTurns.slice(0, 12).map((t) => (
              <div key={t.invocation} className="flex items-center justify-between py-1.5 text-[11.5px]">
                <span className="w-10 font-mono" style={{ color: 'var(--muted)' }}>
                  #{t.invocation}
                </span>
                <span className="w-16 font-semibold num">{fmtKo(t.contextAtCall)}</span>
                <span
                  className="w-28 num"
                  style={{
                    color: t.compacted ? 'var(--accent)' : t.cacheMiss ? 'var(--danger)' : 'var(--muted)',
                    fontWeight: t.cacheMiss || t.compacted ? 600 : 400,
                  }}
                >
                  {t.compacted
                    ? '압축됨'
                    : t.cacheMiss
                      ? `캐시 깨짐 ${Math.round(t.cacheHitPct)}%`
                      : `캐시 ${Math.round(t.cacheHitPct)}%`}
                </span>
                <span className="flex-1 text-right num" style={{ color: 'var(--muted)' }}>
                  {t.tokPerSec != null ? `${Math.round(t.tokPerSec)} tok/s` : '-'}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="py-1 text-[11.5px]" style={{ color: 'var(--muted)' }}>
            아직 호출 기록이 없습니다.
          </div>
        )
      ) : hasQuota ? (
        <div className="space-y-2.5">
          {isMultiAccountQuota ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: 'var(--fg)' }}>
                  <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" />
                  <span>{quotaView.title}</span>
                </span>
                <span style={{ color: 'var(--muted)' }}>
                  {quotaDisplayMode === 'used' ? '사용량 % · │ 균등' : '남은량 %'}
                </span>
              </div>
              {accountGroups.map((group, idx) => (
                <div
                  key={group.id}
                  className={`space-y-1 ${idx > 0 ? 'pt-2 border-t' : ''}`}
                  style={idx > 0 ? { borderColor: 'var(--border)' } : undefined}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold" style={{ color: 'var(--fg-soft)' }}>
                      {group.label}
                    </span>
                    {group.subtitle && (
                      <span className="truncate text-[10.5px]" style={{ color: 'var(--muted)' }}>
                        {group.subtitle}
                      </span>
                    )}
                  </div>
                  {group.buckets.length > 0 ? (
                    group.buckets.map((b) => renderQuotaRow(b))
                  ) : (
                    <div className="text-[11px]" style={{ color: 'var(--danger)' }}>
                      {group.error || '조회된 한도가 없습니다.'}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: 'var(--fg)' }}>
                  <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" />
                  <span>{quotaView.title}</span>
                </span>
                <span style={{ color: 'var(--muted)' }}>
                  {quotaDisplayMode === 'used' ? '사용량 % · │ 균등' : '남은량 %'}
                </span>
              </div>
              {activeBuckets.map((b) => renderQuotaRow(b))}
            </div>
          )}
          <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--muted)' }}>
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
                  className="px-2 py-0.5 rounded-md border cursor-pointer hover:bg-[var(--surface)]"
                  style={{ borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
                >
                  {quotaView.activeAgyPool === 'gemini' ? 'Claude·GPT 풀 보기' : 'Gemini 풀 보기'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setQuotaDisplayMode((m) => (m === 'used' ? 'remaining' : 'used'))}
                className="px-2 py-0.5 rounded-md border cursor-pointer hover:bg-[var(--surface)]"
                style={{ borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
              >
                {quotaDisplayMode === 'used' ? '남은량 %' : '사용량 %'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 py-1 text-[11.5px]" style={{ color: 'var(--muted)' }}>
          <span>
            {loadingThisQuota
              ? `${quotaView.sourceLabel} 한도를 불러오는 중…`
              : quotaView.error || `${quotaView.title}를 아직 불러오지 못했습니다.`}
          </span>
          <button
            type="button"
            onClick={() => void refreshAccountQuota(true, adapterId)}
            className="px-2 py-0.5 rounded-md border cursor-pointer hover:bg-[var(--surface)] shrink-0"
            style={{ borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
          >
            다시 조회
          </button>
        </div>
      )}
    </div>
  );
}
