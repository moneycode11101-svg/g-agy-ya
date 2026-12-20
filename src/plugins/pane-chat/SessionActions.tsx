import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import { useLayoutStore } from '../../kernel/client';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_PLUGIN_ID,
  ORCHESTRATOR_RPC,
  type OrchestratorStatusSnapshot,
  type OrchestratorTaskRecord,
} from '../agent-orchestrator/types';
import { EMPTY_UX, type SessionBridge, type SessionUx } from './sessionUx';
import { useChatSessionStore } from './chatStore';
import { SideSessionOfferCard } from './SideSessionOfferCard';
import { PeerMessageBanner } from './PeerMessageBanner';

function labelPermissionOption(opt: { optionId: string; name: string; kind?: string }): string {
  const k = (opt.kind || opt.optionId || '').toLowerCase();
  if (k.includes('allow_session') || k === 'session') return '세션 허용';
  if (k.includes('allow_always') || opt.name.toLowerCase().includes('always')) return '항상 허용';
  if (k.includes('allow_once') || k === 'once' || k === 'allow' || opt.name.toLowerCase() === 'allow') return '허용';
  if (k.includes('reject') || k.includes('deny')) return '거부';
  return opt.name;
}

const ROLE_LABELS: Record<string, string> = {
  planner: '기획',
  coder: '구현',
  reviewer: '리뷰',
  researcher: '탐색',
  fast: '빠름',
  general: '일반',
};

function fmtElapsedSec(startedAtMs: number | null, createdAtMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - (startedAtMs || createdAtMs)) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function isLiveStatus(status: OrchestratorTaskRecord['status']): boolean {
  return status === 'running' || status === 'awaiting_user' || status === 'queued';
}

export function SessionActions({ ctx, sessionId, adapter, available, jump }: {
  ctx: SessionBridge;
  sessionId: string;
  adapter: string;
  available: string[];
  jump: (target: string) => void;
}) {
  const [ux, setUx] = useState(EMPTY_UX);
  const [tasks, setTasks] = useState<OrchestratorTaskRecord[]>([]);
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const generation = useRef(0);
  const permissionPrompts = useChatSessionStore((s) => s.permissionPrompts);
  const respondPermission = useChatSessionStore((s) => s.respondPermission);
  const inventory = useLayoutStore(s => Object.values(s.groups).flatMap(group =>
    group.tabs.filter(t => t.paneType === 'chat').map(t => [t.state?.sessionId, t.state?.mode, t.state?.cwd].join(':'))
  ).sort().join('|'));

  const refresh = useCallback(async () => {
    const id = ++generation.current;
    try {
      const next = await ctx.rpc.invoke<SessionUx>(ORCHESTRATOR_RPC.SESSION_UX_GET, { tabSessionId: sessionId });
      if (id === generation.current) setUx({ ...EMPTY_UX, ...next });
    } catch {
      if (id === generation.current) setUx(EMPTY_UX);
    }
    try {
      const snap = await ctx.rpc.invoke<OrchestratorStatusSnapshot | null>(ORCHESTRATOR_RPC.STATUS_GET);
      if (id === generation.current && snap?.tasks) {
        setTasks(snap.tasks.filter(t => t.parentSessionId === sessionId));
      }
    } catch {
      // orchestrator disabled or unavailable
    }
  }, [ctx.rpc, sessionId]);

  useEffect(() => {
    const offUx = ctx.bus.subscribe<{ tabSessionId?: string }>(ORCHESTRATOR_BUS.SESSION_UX_CHANGED, ({ source, payload }) => {
      if (source !== ORCHESTRATOR_PLUGIN_ID) return;
      if (!payload?.tabSessionId || payload.tabSessionId === sessionId) void refresh();
    });
    const offState = ctx.bus.subscribe<OrchestratorStatusSnapshot>(ORCHESTRATOR_BUS.STATE_UPDATED, ({ payload }) => {
      if (!payload?.tasks) return;
      setTasks(payload.tasks.filter(t => t.parentSessionId === sessionId));
    });
    const offTask = ctx.bus.subscribe<OrchestratorTaskRecord>(ORCHESTRATOR_BUS.TASK_UPDATED, ({ payload }) => {
      if (!payload || payload.parentSessionId !== sessionId) return;
      setTasks(prev => {
        const idx = prev.findIndex(t => t.taskId === payload.taskId);
        if (idx >= 0) return prev.map((t, i) => i === idx ? payload : t);
        return [payload, ...prev].slice(0, 12);
      });
    });
    void refresh();
    return () => {
      generation.current++;
      void offUx();
      void offState();
      void offTask();
    };
  }, [ctx.bus, refresh, sessionId, inventory]);

  const hasLiveTask = tasks.some(t => isLiveStatus(t.status));
  useEffect(() => {
    if (!hasLiveTask) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLiveTask]);

  const act = async (method: string, payload: Record<string, unknown>) => {
    setError('');
    try {
      const res = await ctx.rpc.invoke<{ ok: boolean; error?: string } | boolean>(
        method, { tabSessionId: sessionId, ...payload }
      );
      if (res !== true && (!res || !res.ok)) {
        setError((res && res.error) || '요청이 처리되지 않았습니다. 세션 상태를 확인하세요.');
      }
    } catch {
      setError('세션에 연결하지 못했습니다. 협업 설정을 확인하세요.');
    } finally { await refresh(); }
  };

  const offers = ux.offers.filter(o => o.parentSessionId === sessionId && o.status !== 'here' && o.status !== 'started');
  const liveTasks = tasks
    .filter(t => isLiveStatus(t.status))
    .sort((a, b) => (a.status === 'awaiting_user' ? -1 : b.status === 'awaiting_user' ? 1 : b.createdAtMs - a.createdAtMs));
  const recentSettledNotes = ux.notes.slice().reverse();
  const extraLinks = ux.links.filter(l => !l.hidden && !liveTasks.some(t => t.childSessionId === l.tabSessionId));

  if (
    !error &&
    !offers.length &&
    !ux.holds.length &&
    !ux.receipts.length &&
    !liveTasks.length &&
    !recentSettledNotes.length &&
    !ux.peerCandidates.length &&
    !extraLinks.length
  ) {
    return null;
  }

  return (
    <aside aria-label="연결한 세션" className="max-h-[30vh] overflow-y-auto scroll-thin space-y-1.5 text-xs">
      {error && <div role="alert" className="text-[var(--warn)] px-1">{error}</div>}

      {/* 라이브 위임 워커 1줄 스트립 (Mixdog handoff-line 스타일) */}
      {liveTasks.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] divide-y divide-[var(--border)] overflow-hidden">
          {liveTasks.map(task => {
            const awaiting = task.status === 'awaiting_user';
            const running = task.status === 'running';
            const roleLabel = ROLE_LABELS[task.role] || task.role;
            const titleText = task.title || roleLabel;
            const statusText = awaiting
              ? '승인 필요'
              : running
                ? `실행 중 · ${fmtElapsedSec(task.startedAtMs, task.createdAtMs, nowTick)}`
                : '대기 중';
            const dotColor = awaiting ? 'var(--warn)' : running ? 'var(--accent)' : 'var(--muted)';
            const perm = awaiting ? permissionPrompts[task.childSessionId] : undefined;
            return (
              <div
                key={task.taskId}
                className="px-3 py-1.5 text-[11.5px] min-w-0"
                style={awaiting ? { background: 'color-mix(in srgb, var(--warn) 8%, var(--card))' } : undefined}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`size-1.5 rounded-full shrink-0 ${running || awaiting ? 'motion-safe:animate-pulse' : ''}`}
                    style={{ background: dotColor }}
                  />
                  <ProviderIcon adapterId={task.adapterId} size={12.5} tone="brand" className="shrink-0" />
                  <span className="font-medium text-[var(--fg)] truncate min-w-0">{titleText}</span>
                  <span className="text-[var(--border-strong)] shrink-0">·</span>
                  <span
                    className={`shrink-0 num ${awaiting ? 'font-semibold px-1.5 py-px rounded-md text-[10.5px]' : 'text-[var(--muted)]'}`}
                    style={
                      awaiting
                        ? { background: 'color-mix(in srgb, var(--warn) 16%, transparent)', color: 'var(--warn)' }
                        : undefined
                    }
                  >
                    {statusText}
                  </span>
                  <button
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => jump(task.childSessionId)}
                    className="ml-auto inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--surface)] cursor-pointer shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
                  >
                    <span>열기</span>
                    <ArrowUpRight size={11} />
                  </button>
                </div>
                {perm && (
                  <div className="mt-1.5 pt-1.5 border-t border-[var(--border)] flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-[var(--fg-soft)] font-mono truncate max-w-[360px]" title={perm.argsSummary || perm.title}>
                      {perm.toolName}{perm.argsSummary ? `: ${perm.argsSummary}` : ''}
                    </span>
                    <div className="ml-auto flex items-center gap-1 shrink-0">
                      {perm.options.map((opt, idx) => {
                        const isReject = (opt.kind || opt.optionId).toLowerCase().includes('reject') || (opt.kind || opt.optionId).toLowerCase().includes('deny');
                        const isPrimary = idx === 0 && !isReject;
                        return (
                          <button
                            key={opt.optionId}
                            type="button"
                            onMouseDown={e => e.preventDefault()}
                            onClick={() => void respondPermission(task.childSessionId, perm.requestId, opt.optionId, task.adapterId)}
                            className="px-2 py-0.5 rounded-md text-[10.5px] font-medium cursor-pointer transition-opacity hover:opacity-90"
                            style={
                              isPrimary
                                ? { background: 'var(--accent)', color: '#fff' }
                                : isReject
                                  ? { background: 'color-mix(in srgb, var(--danger) 12%, var(--surface))', color: 'var(--danger)' }
                                  : { background: 'var(--surface)', color: 'var(--fg-soft)' }
                            }
                          >
                            {labelPermissionOption(opt)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {offers.map(offer => offer.status === 'offered' ? (
        <SideSessionOfferCard key={offer.proposal_id} offer={offer} available={available} defaultAdapter={adapter}
          onDecide={choice => act(ORCHESTRATOR_RPC.SIDE_DECIDE, choice)} />
      ) : (
        <div key={offer.proposal_id} className="text-[var(--muted)] px-1">
          {offer.title} · {offer.status === 'failed' ? '새 세션 시작 실패' : offer.status === 'accepted' ? '수락됨 · 작업 설명 대기' : '시작 중'}
        </div>
      ))}

      <PeerMessageBanner ux={ux} sessionId={sessionId}
        onDecision={(messageId, decision) => act(ORCHESTRATOR_RPC.PEER_DECIDE_HOLD, { messageId, decision })}
        onRead={messageId => act(ORCHESTRATOR_RPC.PEER_MARK_READ, { messageId })}
        onLink={(targetSessionId, enabled) => act(ORCHESTRATOR_RPC.PEER_LINK, { targetSessionId, enabled })} />

      {/* 완료된 작업 보고 & 연결된 탭 */}
      {(recentSettledNotes.length > 0 || extraLinks.length > 0) && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--sidebar)] divide-y divide-[var(--border)] overflow-hidden">
          {recentSettledNotes.slice(0, 6).map(note => {
            const key = `${note.childSessionId}-${note.createdAtMs}`;
            const isExpanded = Boolean(expandedNotes[key]);
            const failed = note.status === 'failed' || note.status === 'stalled';
            return (
              <div key={key} className="px-3 py-1.5 text-[11.5px]">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="size-1.5 rounded-full shrink-0"
                    style={{ background: failed ? 'var(--danger)' : 'var(--ok)' }}
                  />
                  <span className="font-medium text-[var(--fg-soft)] truncate min-w-0">{note.title}</span>
                  <span className="text-[var(--border-strong)] shrink-0">·</span>
                  <span className="shrink-0 text-[11px]" style={{ color: failed ? 'var(--danger)' : 'var(--muted)' }}>
                    {note.status === 'completed' ? '완료' : failed ? '실패' : note.status}
                  </span>
                  <span className="ml-auto inline-flex items-center gap-1 shrink-0">
                    {note.output && (
                      <button
                        type="button"
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => setExpandedNotes(prev => ({ ...prev, [key]: !isExpanded }))}
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10.5px] text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)] cursor-pointer"
                      >
                        {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        <span>{isExpanded ? '접기' : '결과 보기'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => jump(note.childSessionId)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10.5px] font-medium text-[var(--accent)] hover:bg-[var(--surface)] cursor-pointer"
                    >
                      <span>세션 열기</span>
                      <ArrowUpRight size={10.5} />
                    </button>
                  </span>
                </div>
                {isExpanded && note.output && (
                  <p className="mt-1.5 pt-1.5 border-t border-[var(--border)] whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-[var(--fg)] max-h-40 overflow-y-auto scroll-thin">
                    {note.output}
                  </p>
                )}
              </div>
            );
          })}
          {extraLinks.length > 0 && (
            <div className="px-3 py-1.5 flex items-center flex-wrap gap-2 text-[11px] text-[var(--muted)]">
              <span>연결 탭</span>
              {extraLinks.map(link => (
                <button
                  type="button"
                  key={link.tabSessionId}
                  onMouseDown={e => e.preventDefault()}
                  className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline cursor-pointer truncate max-w-[180px]"
                  onClick={() => jump(link.tabSessionId)}
                >
                  <ProviderIcon adapterId={link.adapterId} size={11} tone="brand" className="shrink-0" />
                  <span className="truncate">{link.title}</span>
                  <ArrowUpRight size={10} className="shrink-0" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
