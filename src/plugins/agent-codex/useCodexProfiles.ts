import { useEffect, useState } from 'react';
import type { DeskClientContext, RuntimeAssetsProjection } from '../../kernel/shared/types';
import type { AgentModelOption } from '../../shared/agentProtocol';
import { CODEX_BUS, CODEX_RPC, type CodexProfile } from './types';

export function useCodexProfiles(
  ctx: Pick<DeskClientContext, 'rpc' | 'bus'>,
  enabled: boolean, selected: string | undefined, cwd: string,
) {
  const [profiles, setProfiles] = useState<CodexProfile[]>([]);
  const [models, setModels] = useState<{ id: string; items: AgentModelOption[] }>();
  const [assets, setAssets] = useState<{ id: string; cwd: string; items: RuntimeAssetsProjection['assets'] }>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () => {
      void ctx.rpc.invoke<CodexProfile[]>(CODEX_RPC.PROFILES).then(rows => {
        if (live) { setProfiles(rows); setError(''); }
      }).catch(() => { if (live) setError('계정 목록을 확인할 수 없습니다.'); });
    };
    load();
    window.addEventListener('focus', load);
    const unsubscribe = ctx.bus.subscribe(CODEX_BUS.PROFILES_UPDATED, load);
    return () => {
      live = false;
      window.removeEventListener('focus', load);
      void unsubscribe();
    };
  }, [enabled, ctx.rpc, ctx.bus]);

  const profile = enabled ? profiles.find(p => p.id === selected) : undefined;
  const id = profile?.id;
  useEffect(() => {
    if (!id) return;
    let live = true;
    void ctx.rpc.invoke<AgentModelOption[]>(CODEX_RPC.MODELS_LIST, { profileId: id, force: revision > 0 })
      .then(items => { if (live) setModels({ id, items }); })
      .catch(() => { if (live) setError('이 계정의 모델 목록을 불러오지 못했습니다.'); });
    return () => { live = false; };
  }, [id, ctx.rpc, revision]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    void ctx.rpc.invoke<RuntimeAssetsProjection>(CODEX_RPC.ASSETS_SCAN, { profileId: id, cwd })
      .then(result => { if (live) setAssets({ id, cwd, items: result.assets }); })
      .catch(() => {});
    return () => { live = false; };
  }, [id, cwd, ctx.rpc]);

  return {
    profiles, current: selected ? profile : profiles[0],
    error: error || (selected && profiles.length && !profile ? '기존 계정이나 프로필 경로를 확인해 주세요.' : ''),
    models: id && models?.id === id ? models.items : undefined,
    assets: id && assets?.id === id && assets.cwd === cwd ? assets.items : undefined,
    refresh: () => refresh(n => n + 1),
  };
}
