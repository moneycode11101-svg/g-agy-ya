import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLayoutStore } from '../../kernel/client';
import { ORCHESTRATOR_BUS, ORCHESTRATOR_PLUGIN_ID, ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { EMPTY_UX, type SessionBridge, type SessionUx } from './sessionUx';
import { SideSessionOfferCard } from './SideSessionOfferCard';
import { PeerMessageBanner } from './PeerMessageBanner';

export function SessionActions({ ctx, sessionId, adapter, available, jump }: {
  ctx: SessionBridge;
  sessionId: string;
  adapter: string;
  available: string[];
  jump: (target: string) => void;
}) {
  const [ux, setUx] = useState(EMPTY_UX);
  const [error, setError] = useState('');
  const generation = useRef(0);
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
  }, [ctx.rpc, sessionId]);
  useEffect(() => {
    const off = ctx.bus.subscribe<{ tabSessionId?: string }>(ORCHESTRATOR_BUS.SESSION_UX_CHANGED, ({ source, payload }) => {
      if (source !== ORCHESTRATOR_PLUGIN_ID) return;
      if (!payload?.tabSessionId || payload.tabSessionId === sessionId) void refresh();
    });
    void refresh();
    return () => { generation.current++; void off(); };
  }, [ctx.bus, refresh, sessionId, inventory]);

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
  if (!error && !offers.length && !ux.holds.length && !ux.receipts.length && !ux.notes.length &&
      !ux.peerCandidates.length && !ux.links.length) return null;
  return (
    <aside aria-label="연결한 세션" className="max-h-[29vh] overflow-auto scroll-thin space-y-2 text-xs">
      {error && <div role="alert" className="text-[var(--warn)]">{error}</div>}
      {offers.map(offer => offer.status === 'offered' ? (
        <SideSessionOfferCard key={offer.proposal_id} offer={offer} available={available} defaultAdapter={adapter}
          onDecide={choice => act(ORCHESTRATOR_RPC.SIDE_DECIDE, choice)} />
      ) : (
        <div key={offer.proposal_id} className="text-[var(--muted)]">
          {offer.title} · {offer.status === 'failed' ? '새 세션 시작 실패' : offer.status === 'accepted' ? '수락됨 · 작업 설명 대기' : '시작 중'}
        </div>
      ))}
      <PeerMessageBanner ux={ux} sessionId={sessionId}
        onDecision={(messageId, decision) => act(ORCHESTRATOR_RPC.PEER_DECIDE_HOLD, { messageId, decision })}
        onRead={messageId => act(ORCHESTRATOR_RPC.PEER_MARK_READ, { messageId })}
        onLink={(targetSessionId, enabled) => act(ORCHESTRATOR_RPC.PEER_LINK, { targetSessionId, enabled })} />
      {(ux.links.length > 0 || ux.notes.length > 0) && (
        <details className="text-[var(--muted)]">
          <summary className="cursor-pointer py-1">연결된 탭 {ux.links.length} · 작업 보고 {ux.notes.length}</summary>
          <div className="flex flex-wrap gap-2 py-1">
            {ux.links.map(link => <button type="button" key={link.tabSessionId}
              className="text-[var(--accent)] hover:underline truncate" onClick={() => jump(link.tabSessionId)}>
              {link.title} ↗
            </button>)}
          </div>
          {ux.notes.slice().reverse().map(note => (
            <details key={note.childSessionId + '-' + note.createdAtMs} className="py-1">
              <summary className="cursor-pointer">{note.title} · {note.status}</summary>
              <p className="whitespace-pre-wrap break-words text-[var(--fg)] py-1">{note.output}</p>
            </details>
          ))}
        </details>
      )}
    </aside>
  );
}
