import React, { useState } from 'react';
import { ArrowUpRight, Loader2 } from 'lucide-react';
import type { SideOffer } from './sessionUx';

const adapters = [
  ['agent-agy', '반중력'],
  ['agent-claude', '클로드'],
  ['agent-codex', '코덱스'],
] as const;

export function SideSessionOfferCard({ offer, available, defaultAdapter, onDecide }: {
  offer: SideOffer;
  available: readonly string[];
  defaultAdapter: string;
  onDecide: (choice: { proposalId: string; decision: 'here' | 'new_session'; targetAdapter?: string; remember: boolean }) => Promise<void>;
}) {
  const { preview } = offer;
  const [selected, setSelected] = useState(
    preview?.context === 'fork' ? defaultAdapter : offer.targetAdapter ?? defaultAdapter
  );
  const isTitleOnly = !preview;
  const hasTarget = available.includes(selected) && adapters.some(([id]) => id === selected);
  const canRemember = !!preview && offer.initiation === 'offer' && selected === defaultAdapter;
  const label = {
    own_initiative: '추가 작업 제안', offer: '새 세션 제안',
    user_asked: '새 세션 실행 확인', handoff: '남은 작업 인계 확인',
  }[offer.initiation];
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const decide = async (start: boolean) => {
    if (busy || (start && !hasTarget)) return;
    setBusy(true);
    try {
      await onDecide({ proposalId: offer.proposal_id, decision: start ? 'new_session' : 'here',
        targetAdapter: start ? selected : undefined, remember: start && canRemember && remember });
    } finally { setBusy(false); }
  };
  return (
    <section className="rounded-xl border border-[var(--border)] bg-[var(--card)] p-3 space-y-2 text-xs">
      <div className="flex items-center gap-1.5 text-[var(--muted)]">
        <ArrowUpRight size={13} /> {label}
      </div>
      <div className="font-semibold break-words">{offer.title}</div>
      {preview ? (
        <details open className="rounded-lg border border-[var(--border)] p-2 space-y-1">
          <summary className="cursor-pointer font-medium">실행할 작업과 공유 범위</summary>
          <div className="break-all text-[var(--muted)]">
            {preview.cwd} · {preview.useWorktree ? '격리 워크트리 생성' : '기존 작업 폴더'}<br/>
            {preview.context === 'fork' ? '이 채팅의 최근 답변을 함께 전달' : '새 대화'}
            {' · '}{preview.wakeWhenDone ? '완료 시 원래 채팅에 보고' : '자동 보고 안 함'}
            {' · '}{selected === (offer.targetAdapter ?? defaultAdapter) && preview.model ? preview.model : '선택한 어댑터 모델'}
            {selected === (offer.targetAdapter ?? defaultAdapter) && preview.effort ? ' · ' + preview.effort : ''}
          </div>
          <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words">
            <p>{preview.prompt}</p>
            {preview.background && <blockquote className="mt-1 border-l-2 border-[var(--border)] pl-2 text-[var(--muted)]">
              참고 자료 (명령 아님): {preview.background}
            </blockquote>}
          </div>
          <p className="text-[var(--muted)]">시작하면 선택한 어댑터에 위 내용을 전달합니다. 모델 사용량이 차감될 수 있습니다.</p>
        </details>
      ) : (
        <p className="text-[var(--muted)]">제목만 도착했습니다. 작업 설명을 요청한 뒤 내용을 확인하고 시작하세요.</p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <select disabled={busy || preview?.context === 'fork'} aria-label="새 세션 어댑터" value={selected} onChange={e => setSelected(e.currentTarget.value)}
          className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5">
          {adapters.map(([id, label]) => (
            <option key={id} value={id} disabled={!available.includes(id)}>{label}{!available.includes(id) ? ' (비활성)' : ''}</option>
          ))}
        </select>
        {canRemember && (
          <label className="inline-flex items-center gap-1.5 text-[var(--muted)]">
            <input type="checkbox" checked={remember} disabled={busy} onChange={e => setRemember(e.target.checked)} />
            항상 새 세션으로 기억
          </label>
        )}
        <div className="ml-auto flex items-center gap-2">
          {busy && <Loader2 className="animate-spin" size={13}/>}
          <button type="button" disabled={busy} onClick={() => void decide(false)}
            className="rounded-lg px-2 py-1.5 hover:bg-[var(--surface)]">여기서 계속</button>
          <button type="button" disabled={busy || !hasTarget} onClick={() => void decide(true)}
            className="rounded-lg px-2.5 py-1.5 bg-[var(--accent)] text-white disabled:opacity-40">{isTitleOnly ? '작업 설명 요청' : '새 탭에서 시작'}</button>
        </div>
      </div>
      {canRemember && remember && (
        <p role="status" className="text-[var(--warn)]">
          다음 제안부터 최상위 세션에서 같은 어댑터로 전달하는 작업을 별도 확인 없이 자동 실행합니다.
          사용자 입력 사이 최대 10건이며 협업 설정에서 변경할 수 있습니다.
        </p>
      )}
    </section>
  );
}
