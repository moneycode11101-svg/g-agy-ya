import React, { useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Shield } from 'lucide-react';
import { receiptLabel, type SessionUx } from './sessionUx';

export function PeerMessageBanner({ ux, sessionId, onDecision, onRead, onLink }: {
  ux: SessionUx;
  sessionId: string;
  onDecision: (id: string, decision: 'released' | 'dropped') => Promise<void>;
  onRead: (id: string) => Promise<void>;
  onLink: (id: string, enabled: boolean) => Promise<void>;
}) {
  const [reviewLink, setReviewLink] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const act = async (key: string, action: () => Promise<void>) => {
    if (pending !== null) return;
    setPending(key);
    try { await action(); } finally { setPending(null); }
  };
  const title = (id: string) =>
    ux.links.find(row => row.tabSessionId === id)?.title || ux.peerCandidates.find(row => row.tabSessionId === id)?.title || id;
  const holds = ux.holds.filter(h => h.targetSessionId === sessionId && h.hold === 'held');
  const receipts = ux.receipts.filter(r => r.targetSessionId === sessionId || r.fromSessionId === sessionId).slice(0, 20);
  return (
    <>
      {holds.map(h => (
        <section key={h.messageId} className="rounded-xl border border-[var(--border)] p-3 space-y-2 text-xs bg-[var(--card)]">
          <div className="flex items-center gap-1.5 text-[var(--warn)]">
            <Shield size={13} /><b className="truncate">{title(h.fromSessionId)}</b><span className="shrink-0">피어 메시지 · 보류됨</span>
          </div>
          <blockquote className="whitespace-pre-wrap break-words border-l-2 border-[var(--border-strong)] pl-2">{h.message}</blockquote>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[var(--muted)]">전달만 승인합니다. 도구 실행 권한은 주지 않습니다.</span>
            <button type="button" disabled={pending !== null} className="ml-auto rounded-lg px-2 py-1.5 hover:bg-[var(--surface)]"
              onClick={() => void act(h.messageId, () => onDecision(h.messageId, 'dropped'))}>거절</button>
            <button type="button" disabled={pending !== null} className="rounded-lg px-2 py-1.5 bg-[var(--accent)] text-white"
              onClick={() => void act(h.messageId, () => onDecision(h.messageId, 'released'))}>전달 승인</button>
          </div>
        </section>
      ))}
      {(receipts.length > 0 || ux.peerCandidates.length > 0) && (
        <details className="text-xs text-[var(--muted)]">
          <summary className="cursor-pointer py-1">
            세션 연결 · 메시지 {receipts.length}
            {receipts.length > 0 && <span className="ml-2 rounded-lg bg-[var(--surface)] px-2 py-1">{receiptLabel(receipts[0])}</span>}
          </summary>
          {ux.peerCandidates.length > 0 && <div className="py-2">
            <p>연결한 두 탭은 대화 기록(보관된 내용 포함)을 서로 조회·검색하고 메시지를 보낼 수 있습니다. 연결은 도구 실행 승인이 아닙니다.</p>
            {ux.peerCandidates.map(item => (
              <div key={item.tabSessionId} className="flex items-center gap-2 py-1.5">
                <span title={item.tabSessionId} className="truncate">{item.title} · {item.adapterId} · {item.tabSessionId.slice(-6)}</span>
                {!item.linked && reviewLink === item.tabSessionId ? (
                  <div className="ml-auto flex items-center gap-2 flex-wrap">
                    <button type="button" disabled={pending !== null} onClick={() => setReviewLink(null)}>취소</button>
                    <button type="button" disabled={pending !== null}
                      className="rounded-lg bg-[var(--accent)] text-white px-2 py-1"
                      onClick={() => void act(item.tabSessionId, async () => {
                        setReviewLink(null);
                        await onLink(item.tabSessionId, true);
                      })}>양쪽 대화 조회·메시지 공유 허용</button>
                  </div>
                ) : (
                  <button type="button" disabled={pending !== null} aria-pressed={item.linked}
                    className="shrink-0 ml-auto rounded-lg border border-[var(--border)] px-2 py-1 text-[var(--fg)]"
                    onClick={() => item.linked ? void act(item.tabSessionId, () => onLink(item.tabSessionId, false))
                      : setReviewLink(item.tabSessionId)}>
                    {item.linked ? '공유 해제' : '연결 검토'}
                  </button>
                )}
              </div>
            ))}
          </div>}
          {receipts.map(r => {
            const incoming = r.targetSessionId === sessionId;
            return <div key={r.messageId} className="flex items-center gap-2 py-1">
              {incoming ? <ArrowDownLeft size={13} /> : <ArrowUpRight size={13} />}
              <span className="truncate">{title(incoming ? r.fromSessionId : r.targetSessionId)}</span>
              <span className="ml-auto rounded-lg px-2 py-0.5 bg-[var(--surface)] shrink-0"
                title={r.status === 'delivered' ? '상대 턴 시작을 확인했습니다. 작업 완료를 뜻하지 않습니다.' : undefined}>
                {receiptLabel(r)}{r.readAt ? ' · 읽음' : ''}{r.repliedAt ? ' · 답장함' : ''}
              </span>
              {incoming && !r.readAt && r.status === 'delivered' &&
                <button type="button" disabled={pending !== null} className="shrink-0 text-[var(--accent)]"
                  onClick={() => void act(r.messageId, () => onRead(r.messageId))}>읽음 표시</button>}
            </div>;
          })}
        </details>
      )}
    </>
  );
}
