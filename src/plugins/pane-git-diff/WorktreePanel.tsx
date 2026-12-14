import React, { useEffect, useState } from 'react';
import type { DeskClientContext } from '../../kernel/client';

type Worktrees = {
  root: string;
  primary: boolean;
  items: Array<{ path: string; branch: string; slug: string | null; locked: boolean }>;
};

export function WorktreePanel({ ctx, cwd, refresh }: { ctx: DeskClientContext; cwd: string; refresh: () => void }) {
  const [data, setData] = useState<Worktrees>();
  const [slug, setSlug] = useState('');
  const [removing, setRemoving] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let stale = false;
    ctx.rpc.invoke<Worktrees>('pane-git-diff:worktree-list', { cwd }).then(
      info => { if (!stale) setData(info); },
      e => { if (!stale) setError(String(e)); },
    );
    return () => { stale = true; };
  }, [ctx, cwd, version]);

  const modify = async (action: 'create' | 'remove', name: string) => {
    if (!data?.primary || busy) return;
    setBusy(true);
    setError('');
    try {
      await ctx.rpc.invoke('pane-git-diff:worktree-' + action, { cwd: data.root, slug: name });
      if (action === 'create') setSlug('');
      setRemoving(undefined);
      setVersion(v => v + 1);
      refresh();
      ctx.ui.toast(action === 'create' ? '격리 워크트리를 만들었습니다.' : '작업 폴더를 정리했습니다. 브랜치는 보존됩니다.', 'info');
    } catch (e) {
      setError(e instanceof Error ? e.message : '워크트리 변경 실패');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="shrink-0 border-b p-2 space-y-1.5 max-h-48 overflow-y-auto" style={{ borderColor: 'var(--border)' }}>
      <div className="flex gap-2 items-center">
        <strong>워크트리</strong>
        <button type="button" disabled={busy} onClick={() => { setError(''); setVersion(v => v + 1); }}>새로고침</button>
        {data && !data.primary && <span>생성·정리는 기본 저장소에서만 가능합니다.</span>}
      </div>
      {data?.primary && (
        <form className="flex gap-1 items-center" onSubmit={e => { e.preventDefault(); void modify('create', slug); }}>
          <span>.agy-worktrees/</span>
          <input className="min-w-0 flex-1 border rounded px-2 py-1" placeholder="작업 이름" aria-label="새 워크트리 이름"
            value={slug} required maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}"
            onChange={e => setSlug(e.target.value)} disabled={busy} />
          <button className="rounded px-2 py-1 disabled:opacity-40" style={{ background: 'var(--card)' }} disabled={busy || !slug}>+ 격리 생성</button>
        </form>
      )}
      {data?.items.map(item => (
        <div key={item.path} className="flex gap-2 items-center">
          <button type="button" title={item.path + ' · Diff로 열기'} className="text-left flex-1 min-w-0 truncate hover:underline"
            onClick={() => ctx.workspace.openTab('diff', { cwd: item.path })}>
            {item.locked ? '잠김 · ' : ''}{item.branch || '분리된 HEAD'} · {item.path}
          </button>
          {data.primary && item.slug && !item.locked && (removing === item.slug ? (
            <>
              <button type="button" disabled={busy} style={{ color: 'var(--danger)' }} onClick={() => void modify('remove', item.slug!)}>폴더만 삭제 확인</button>
              <button type="button" disabled={busy} onClick={() => setRemoving(undefined)}>취소</button>
            </>
          ) : <button type="button" disabled={busy} onClick={() => setRemoving(item.slug!)}>정리</button>)}
        </div>
      ))}
      {error && <div role="alert" className="break-all" style={{ color: 'var(--danger)' }}>{error}</div>}
    </section>
  );
}
