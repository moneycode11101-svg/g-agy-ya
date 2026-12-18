import { useEffect, useState } from 'react';
import type { DeskClientContext, RuntimeAssetsProjection } from '../../kernel/shared/types';
import type { AgentModelOption } from '../../shared/agentProtocol';
import type { ChatProfile } from '../../shared/chatProfiles';

export function useChatProfiles(
  ctx: Pick<DeskClientContext, 'rpc' | 'bus'>,
  adapter: string | undefined, selected: string | undefined, cwd: string,
) {
  const [result, setProfiles] = useState<{ adapter: string; rows: ChatProfile[] }>();
  const [models, setModels] = useState<{ id: string; items: AgentModelOption[] }>();
  const [assets, setAssets] = useState<{ id: string; cwd: string; items: RuntimeAssetsProjection['assets'] }>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!adapter) return;
    let live = true;
    let request = 0;
    const load = () => {
      const seq = ++request;
      void ctx.rpc.invoke<ChatProfile[]>(adapter + ':profiles.list').then(rows => {
        if (live && seq === request) { setProfiles({ adapter, rows }); setError(''); }
      }).catch(() => { if (live && seq === request) { setProfiles(undefined); setError('계정 목록을 확인할 수 없습니다.'); } });
    };
    load();
    window.addEventListener('focus', load);
    const unsubscribe = ctx.bus.subscribe(adapter + ':profiles.updated', load);
    return () => {
      live = false;
      window.removeEventListener('focus', load);
      void unsubscribe();
    };
  }, [adapter, ctx.rpc, ctx.bus]);

  const profiles = result && result.adapter === adapter ? result.rows : [];
  const profile = profiles.find(p => p.id === selected);
  const id = profile?.id;
  useEffect(() => {
    if (!id) return;
    let live = true;
    void ctx.rpc.invoke<AgentModelOption[]>(adapter + ':models.list', { profileId: id, force: revision > 0 })
      .then(items => { if (live) setModels({ id, items }); })
      .catch(() => { if (live) setError('이 계정의 모델 목록을 불러오지 못했습니다.'); });
    return () => { live = false; };
  }, [id, ctx.rpc, revision, adapter]);

  useEffect(() => {
    if (!id || adapter !== 'agent-codex') return;
    let live = true;
    void ctx.rpc.invoke<RuntimeAssetsProjection>(adapter + ':assets.scan', { profileId: id, cwd })
      .then(result => { if (live) setAssets({ id, cwd, items: result.assets }); })
      .catch(() => {});
    return () => { live = false; };
  }, [id, cwd, ctx.rpc, adapter]);

  return {
    profiles, current: profile,
    error: error || (selected && result?.adapter === adapter && !profile ? '기존 계정이나 프로필 경로를 확인해 주세요.' : ''),
    models: id && models?.id === id ? models.items : undefined,
    assets: id && assets?.id === id && assets.cwd === cwd ? assets.items : undefined,
    refresh: () => refresh(n => n + 1),
  };
}
