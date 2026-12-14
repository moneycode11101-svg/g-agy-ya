import React, { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { askSeparately, quotedReference, type QuickAsk, type SessionBridge } from './sessionUx';

export function BtwQuickAskPopover({ ctx, ask, onClose, onContinue }: {
  ctx: SessionBridge;
  ask: QuickAsk;
  onClose: () => void;
  onContinue: (text: string) => void;
}) {
  const [answer, setAnswer] = useState('');
  const [result, setResult] = useState<{ error?: string } | null>(null);

  useEffect(() => {
    let cancel: (() => void) | undefined;
    const start = setTimeout(() => {
      cancel = askSeparately(ctx, ask, setAnswer, error => setResult({ error }));
    }, 0);
    return () => { clearTimeout(start); cancel?.(); };
  }, [ask, ctx]);

  return (
    <section role="dialog" aria-label="곁질문" onKeyDown={e => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    }} className="rounded-2xl border border-[var(--border)] bg-[var(--card)] p-3 text-xs space-y-2 shadow-lg">
      <div className="flex items-center gap-2">
        <strong>곁질문</strong>
        <span className="text-[var(--muted)]">본 채팅과 별도 · 현재 모델 사용량 차감 가능</span>
        <button type="button" className="ml-auto p-1" onClick={onClose} aria-label="곁질문 닫기"><X size={14} /></button>
      </div>
      <div className="max-h-[29vh] overflow-auto space-y-2 whitespace-pre-wrap break-words leading-relaxed">
        <div className="text-[var(--muted)]">{ask.question}</div>
        {answer && <div>{answer}</div>}
        {!result && <div role="status" className="flex items-center gap-1"><Loader2 className="animate-spin" size={13}/>응답 중</div>}
        {result?.error && <div role="alert" className="text-[var(--warn)]">{result.error}</div>}
      </div>
      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onClose} className="rounded-lg px-2 py-1">{result ? '닫기' : '중지하고 닫기'}</button>
        <button type="button" disabled={!result} className="rounded-lg px-2 py-1 bg-[var(--accent)] text-white disabled:opacity-50"
          title="질문과 답변을 입력창에 옮깁니다. 직접 확인한 뒤 전송하세요."
          onClick={() => onContinue(quotedReference('btw', '질문: ' + ask.question + (answer ? '\n답변: ' + answer : '')))}>
          본 채팅으로 이어가기
        </button>
      </div>
    </section>
  );
}
